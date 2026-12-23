import type { FastifyInstance } from "fastify";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import { loadEnv } from "../../src/env.js";
import { MediaService } from "../../src/media/media-service.js";
import { FsObjectStore } from "../../src/media/object-store.js";
import { createUser, type TestUser } from "./helpers.js";

/**
 * ROADMAP Horizonte 2, "delete-that-cascades": lo derivado del texto capturado
 * (entidades, tareas, acciones) no puede sobrevivir a la captura borrada.
 */
const databaseUrl = process.env.DATABASE_URL;

describe.skipIf(!databaseUrl)("delete cascade", () => {
  let app: FastifyInstance;
  let db: pg.Client;
  let alice: TestUser;
  let bob: TestUser;
  let mediaRoot: string;
  let store: FsObjectStore;
  const stamp = Date.now();
  let seq = 0;

  beforeAll(async () => {
    mediaRoot = await mkdtemp(join(tmpdir(), "nova-delete-cascade-"));
    store = new FsObjectStore(mediaRoot);
    await migrate(databaseUrl!);
    app = await buildApp({
      ocr: null,
      env: loadEnv({
        DATABASE_URL: databaseUrl,
        NOVA_RATE_LIMIT_PREFIX: `test-dc-${stamp}`,
        NOVA_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
        NOVA_MEDIA_FS_ROOT: mediaRoot,
      }),
    });
    await app.ready();
    alice = await createUser(app, `dc-alice-${stamp}@example.test`);
    bob = await createUser(app, `dc-bob-${stamp}@example.test`);
    db = new pg.Client({ connectionString: databaseUrl });
    await db.connect();
  });

  afterAll(async () => {
    await app?.close();
    await db?.end();
    if (mediaRoot) await rm(mediaRoot, { recursive: true, force: true });
  });

  async function createProject(user: TestUser): Promise<string> {
    const res = await user.inject({
      method: "POST",
      url: "/v1/projects",
      payload: { name: `Cascade ${++seq}` },
    });
    expect(res.statusCode).toBe(201);
    return res.json().id as string;
  }

  async function capture(user: TestUser, projectId: string | null = null): Promise<string> {
    const res = await user.inject({
      method: "POST",
      url: "/v1/context/moments",
      payload: {
        source_mode: "instant_capture",
        source_meta: { url: "https://cascade.example.com/x", title: "Cascade" },
        extracted_text: "Cascade fixture text",
        project_id: projectId,
      },
    });
    expect(res.statusCode).toBe(201);
    return res.json().id as string;
  }

  /** Lo que escribe el worker de enriquecimiento: entidad + mención. */
  async function mention(user: TestUser, momentId: string, name: string): Promise<void> {
    await db.query(
      `WITH entity AS (
         INSERT INTO entities (user_id, kind, name, normalized)
         VALUES ($1, 'person', $2, lower($2))
         ON CONFLICT (user_id, kind, normalized) DO UPDATE SET name = entities.name
         RETURNING id)
       INSERT INTO entity_mentions (moment_id, entity_id) SELECT $3, id FROM entity`,
      [user.userId, name, momentId],
    );
  }

  async function entityNames(user: TestUser): Promise<string[]> {
    const { rows } = await db.query<{ name: string }>(
      `SELECT name FROM entities WHERE user_id = $1 ORDER BY name`,
      [user.userId],
    );
    return rows.map((r) => r.name);
  }

  async function insertTaskAndAction(
    user: TestUser,
    momentId: string,
    projectId: string | null,
    client: pg.Client = db,
  ): Promise<void> {
    await client.query(
      `INSERT INTO tasks (user_id, project_id, moment_id, title) VALUES ($1, $2, $3, 'derived task')`,
      [user.userId, projectId, momentId],
    );
    await client.query(
      `INSERT INTO actions (user_id, project_id, moment_id, action_type, risk_tier, status, payload)
       VALUES ($1, $2, $3, 'nova_task', 0, 'proposed', '{"title":"derived action"}')`,
      [user.userId, projectId, momentId],
    );
  }

  async function count(table: "tasks" | "actions", user: TestUser): Promise<number> {
    const { rows } = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${table} WHERE user_id = $1`,
      [user.userId],
    );
    return rows[0]!.n;
  }

  describe("DELETE /v1/context/moments/:id", () => {
    it("borra las entidades que solo mencionaba esa captura y conserva las compartidas", async () => {
      const doomed = await capture(alice);
      const kept = await capture(alice);
      const bobs = await capture(bob);
      await mention(alice, doomed, "Only Doomed");
      await mention(alice, doomed, "Shared Person");
      await mention(alice, kept, "Shared Person");
      await mention(bob, bobs, "Only Doomed");

      const res = await alice.inject({ method: "DELETE", url: `/v1/context/moments/${doomed}` });
      expect(res.statusCode).toBe(200);

      expect(await entityNames(alice)).toEqual(["Shared Person"]);
      expect(await entityNames(bob)).toEqual(["Only Doomed"]);
      const audit = await db.query(
        `SELECT detail FROM audit_log WHERE event_type = 'moment.delete' AND subject_id = $1`,
        [doomed],
      );
      expect(audit.rows[0].detail.deleted_entities).toBe(1);
      expect(JSON.stringify(audit.rows[0].detail)).not.toContain("Doomed");
    });

    it("recoge también las entidades huérfanas que dejaron borrados anteriores", async () => {
      await db.query(
        `INSERT INTO entities (user_id, kind, name, normalized)
         VALUES ($1, 'org', 'Old Orphan', 'old orphan')`,
        [alice.userId],
      );
      const doomed = await capture(alice);

      await alice.inject({ method: "DELETE", url: `/v1/context/moments/${doomed}` });

      expect(await entityNames(alice)).not.toContain("Old Orphan");
    });

    it("no deja una acción huérfana si se inserta mientras se borra la captura", async () => {
      const momentId = await capture(bob);
      await deleteDuring(bob, `/v1/context/moments/${momentId}`, (writer) =>
        writer.query(
          `INSERT INTO actions (user_id, moment_id, action_type, risk_tier, status, payload)
           VALUES ($1, $2, 'nova_task', 0, 'proposed', '{"title":"racing action"}')`,
          [bob.userId, momentId],
        ),
      );
      const { rows } = await db.query(
        `SELECT count(*)::int AS n FROM actions WHERE user_id = $1 AND payload->>'title' = 'racing action'`,
        [bob.userId],
      );
      expect(rows[0].n).toBe(0);
    });

    it("borra también el blob de una imagen que se registra mientras se borra la captura", async () => {
      const momentId = await capture(bob);
      const key = `${bob.userId}/${momentId}/racing`;
      await store.put(key, Buffer.from("ciphertext"));
      await deleteDuring(bob, `/v1/context/moments/${momentId}`, (writer) =>
        writer.query(
          `INSERT INTO moment_media (moment_id, user_id, kind, storage_key, content_type)
           VALUES ($1, $2, 'screenshot', $3, 'image/png')`,
          [momentId, bob.userId, key],
        ),
      );
      expect(await store.get(key)).toBeNull();
    });

    it("no deja el blob si la captura ya no existe al registrar la imagen", async () => {
      const written: string[] = [];
      const recording = new FsObjectStore(mediaRoot);
      const put = recording.put.bind(recording);
      recording.put = async (key, data) => {
        written.push(key);
        await put(key, data);
      };
      const pool = new pg.Pool({ connectionString: databaseUrl });
      try {
        const media = new MediaService(pool, recording, [randomBytes(32)]);
        await expect(
          media.storeMomentImages(
            bob.userId,
            randomUUID(),
            [{ dataUrl: "data:image/png;base64,AAAA", kind: "screenshot" }],
            "applied",
          ),
        ).rejects.toThrow();
      } finally {
        await pool.end();
      }
      expect(written).toHaveLength(1);
      expect(await store.get(written[0]!)).toBeNull();
    });
  });

  describe("DELETE /v1/projects/:id", () => {
    it("alcanza una captura que entra en el proyecto mientras se borra", async () => {
      const erin = await createUser(app, `dc-erin-${stamp}@example.test`);
      const project = await createProject(erin);
      const momentId = randomUUID();
      const res = await deleteDuring(
        erin,
        `/v1/projects/${project}?delete_moments=true`,
        async (writer) => {
          await writer.query(
            `INSERT INTO context_moments (id, user_id, project_id, source_mode)
             VALUES ($1, $2, $3, 'instant_capture')`,
            [momentId, erin.userId, project],
          );
          await writer.query(
            `INSERT INTO embeddings (user_id, owner_kind, owner_id, model, embedding)
             VALUES ($1, 'moment', $2, 'fake', array_fill(0.5, ARRAY[1536])::vector)`,
            [erin.userId, momentId],
          );
          await writer.query(
            `INSERT INTO tasks (user_id, moment_id, title) VALUES ($1, $2, 'racing task')`,
            [erin.userId, momentId],
          );
        },
      );
      expect(res.json().moments).toBe(1);
      const { rows } = await db.query(
        `SELECT (SELECT count(*)::int FROM context_moments WHERE user_id = $1) AS moments,
                (SELECT count(*)::int FROM embeddings WHERE user_id = $1) AS embeddings,
                (SELECT count(*)::int FROM tasks WHERE user_id = $1) AS tasks`,
        [erin.userId],
      );
      expect(rows[0]).toEqual({ moments: 0, embeddings: 0, tasks: 0 });
    });

    it("no se interbloquea con el worker cuando propone una acción de una de sus capturas", async () => {
      const frank = await createUser(app, `dc-frank-${stamp}@example.test`);
      const project = await createProject(frank);
      const momentId = await capture(frank, project);
      // La FK del INSERT del worker bloquea primero la captura y luego el proyecto.
      await deleteDuring(
        frank,
        `/v1/projects/${project}?delete_moments=true`,
        (writer) =>
          writer.query("SELECT 1 FROM context_moments WHERE id = $1 FOR KEY SHARE", [momentId]),
        (writer) => insertTaskAndAction(frank, momentId, project, writer),
      );
      expect(await count("tasks", frank)).toBe(0);
      expect(await count("actions", frank)).toBe(0);
    });

    it("con delete_moments=true borra entidades, tareas y acciones de sus capturas", async () => {
      const carol = await createUser(app, `dc-carol-${stamp}@example.test`);
      const doomedProject = await createProject(carol);
      const otherProject = await createProject(carol);
      const doomed = await capture(carol, doomedProject);
      const kept = await capture(carol, otherProject);
      await mention(carol, doomed, "Project Only");
      await mention(carol, doomed, "Across Projects");
      await mention(carol, kept, "Across Projects");
      // Derivadas de la captura pero colgadas de otro proyecto o de ninguno.
      await insertTaskAndAction(carol, doomed, otherProject);
      await insertTaskAndAction(carol, doomed, null);
      await insertTaskAndAction(carol, kept, otherProject);

      const res = await carol.inject({
        method: "DELETE",
        url: `/v1/projects/${doomedProject}?delete_moments=true`,
      });
      expect(res.statusCode).toBe(200);

      expect(await entityNames(carol)).toEqual(["Across Projects"]);
      expect(await count("tasks", carol)).toBe(1);
      expect(await count("actions", carol)).toBe(1);
    });

    it("sin delete_moments conserva capturas, entidades, tareas y acciones", async () => {
      const dave = await createUser(app, `dc-dave-${stamp}@example.test`);
      const project = await createProject(dave);
      const momentId = await capture(dave, project);
      await mention(dave, momentId, "Stays Put");
      await insertTaskAndAction(dave, momentId, project);

      const res = await dave.inject({ method: "DELETE", url: `/v1/projects/${project}` });
      expect(res.statusCode).toBe(200);

      expect(await entityNames(dave)).toEqual(["Stays Put"]);
      expect(await count("tasks", dave)).toBe(1);
      expect(await count("actions", dave)).toBe(1);
    });
  });

  /** Lanza el borrado con una escritura sin confirmar y la confirma cuando el borrado ya espera. */
  async function deleteDuring(
    user: TestUser,
    url: string,
    write: (writer: pg.Client) => Promise<unknown>,
    whileWaiting?: (writer: pg.Client) => Promise<unknown>,
  ) {
    const writer = new pg.Client({ connectionString: databaseUrl });
    await writer.connect();
    try {
      await writer.query("BEGIN");
      await write(writer);
      const pending = Promise.resolve(user.inject({ method: "DELETE", url }));
      await waitForLockWaiter();
      await whileWaiting?.(writer);
      await writer.query("COMMIT");
      const res = await pending;
      expect(res.statusCode).toBe(200);
      return res;
    } finally {
      await writer.end();
    }
  }

  async function waitForLockWaiter(): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt++) {
      const { rows } = await db.query(
        `SELECT 1 FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      if (rows.length) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("the delete never blocked on the writer's lock");
  }
});
