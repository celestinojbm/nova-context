import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { OcrEngine, OcrWord } from "@nova/context-engine/visual-redaction";
import { Queue } from "bullmq";
import type { FastifyInstance } from "fastify";
import { Jimp, JimpMime, intToRGBA } from "jimp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { toCreateMomentRequest } from "../../../../apps/extension/utils/capture.js";
import { loadEnv as loadWorkerEnv } from "../../../worker/src/env.js";
import { startWorker } from "../../../worker/src/worker.js";
import { buildApp } from "../../src/app.js";
import { migrate } from "../../src/db/migrate.js";
import { loadEnv } from "../../src/env.js";
import { authedInject, type AuthedInject } from "./helpers.js";

/**
 * M19: the demo script (docs/DEMO.md) walked end to end, with no cloud keys:
 * the real seed script and demo page, the flags scripts/demo-up.sh exports,
 * the extension's request shape, the API over HTTP and the real enrichment
 * worker on Redis. Only OCR is faked (no language-data download in CI); the
 * real Tesseract path is covered by ocr-e2e.test.ts.
 */
const databaseUrl = process.env.DATABASE_URL;
const redisUrl = process.env.REDIS_URL;

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const RUN = randomUUID().slice(0, 8);
const EMAIL = `demo-e2e-${RUN}@nova.local`;
const PASSWORD = "demo-e2e-password";
const ENRICH_QUEUE = `test-demo-enrich-${RUN}`;
const ACTION_QUEUE = `test-demo-actions-${RUN}`;
const PAGE_URL = "http://localhost:8080/";

const SECRETS = ["ana.demo", "4242 4242", "4242424242424242", "010 0199"];

/** Literal `export KEY=value` pairs from the demo launcher, so the test runs
 * with the demo's own switches and fails if one the flow needs is dropped. */
async function demoUpFlags(): Promise<Record<string, string>> {
  const script = await readFile(join(ROOT, "scripts/demo-up.sh"), "utf8");
  const flags: Record<string, string> = {};
  for (const line of script.matchAll(/^export (NOVA_.*)$/gm)) {
    for (const [, key, value] of line[1]!.matchAll(/(NOVA_[A-Z_]+)=([a-z_]+)(?=\s|$)/g)) {
      flags[key!] = value!;
    }
  }
  return flags;
}

/** What the content script reads from demo/page, plus the suggested instructions. */
async function demoPage() {
  const html = (await readFile(join(ROOT, "demo/page/index.html"), "utf8")).replace(
    /<!--[\s\S]*?-->|<style[\s\S]*?<\/style>/g,
    "",
  );
  const text = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  const instructions = [...html.matchAll(/<em>\s*"([^"]+)"\s*<\/em>/g)].map((m) => m[1]!);
  return {
    title: text(/<title>([\s\S]*?)<\/title>/.exec(html)![1]!),
    mainText: text(/<body>([\s\S]*?)<\/body>/.exec(html)![1]!),
    heading: text(/<h1>([\s\S]*?)<\/h1>/.exec(html)![1]!),
    taskInstruction: instructions[0]!,
    approvalInstruction: instructions[1]!,
  };
}

/** One row of OCR words per line of the page, at fixed pixel positions. */
const OCR_LINES = [
  "Pendiente: revisar el presupuesto de marketing",
  "Email: ana.demo@example.com",
  "Tarjeta: 4242 4242 4242 4242",
  "Teléfono: +1 555 010 0199",
];
const OCR_WORDS: OcrWord[] = OCR_LINES.flatMap((line, row) => {
  let x = 100;
  return line.split(" ").map((text) => {
    const word = { text, x0: x, y0: 200 + row * 120, x1: x + text.length * 24, y1: 244 + row * 120 };
    x = word.x1 + 24;
    return word;
  });
});

class DemoPageOcr implements OcrEngine {
  readonly name = "demo-fake";
  async recognize(): Promise<{ words: OcrWord[] }> {
    return { words: OCR_WORDS };
  }
}

async function until<T>(read: () => Promise<T | undefined>, what: string): Promise<T> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`timed out waiting for ${what}`);
}

interface Moment {
  id: string;
  project_id: string | null;
  redaction_state: string;
  image_redaction: { state: string; masked: number };
  enrichment_status: string;
  media: Array<{ id: string }>;
}

interface Action {
  id: string;
  moment_id: string;
  project_id: string | null;
  status: string;
  payload: { title: string };
}

interface Task {
  title: string;
  project_name: string | null;
  moment_id: string | null;
}

describe.skipIf(!databaseUrl || !redisUrl)("M19: demo flow end to end, no cloud", () => {
  let app: FastifyInstance;
  let worker: ReturnType<typeof startWorker>;
  let baseUrl: string;
  let inject: AuthedInject;
  let page: Awaited<ReturnType<typeof demoPage>>;
  let atlasId: string;
  let captureId: string;

  const seed = () =>
    promisify(execFile)(process.execPath, [join(ROOT, "demo/seed.mjs")], {
      env: {
        PATH: process.env.PATH,
        NOVA_DEMO_API: baseUrl,
        NOVA_DEMO_EMAIL: EMAIL,
        NOVA_DEMO_PASSWORD: PASSWORD,
      },
    });

  const get = async <T>(url: string): Promise<T> => {
    const res = await inject({ url });
    expect(res.statusCode, url).toBe(200);
    return res.json() as T;
  };

  const search = async (query: string) =>
    (
      await inject({ method: "POST", url: "/v1/memory/search", payload: { query } })
    ).json() as { items: Array<{ id: string }> };

  const captureDemoPage = (instruction: string, screenshot: string | null) =>
    inject({
      method: "POST",
      url: "/v1/context/moments",
      payload: toCreateMomentRequest(
        {
          page: {
            title: page.title,
            url: PAGE_URL,
            main_text: page.mainText,
            selected_text: null,
            meta_description: "",
            headings: [page.heading],
            viewport: { w: 1920, h: 1080 },
          },
          screenshotDataUrl: screenshot,
        },
        instruction,
        atlasId,
      ),
    });

  beforeAll(async () => {
    await migrate(databaseUrl!);
    page = await demoPage();
    const flags = {
      ...(await demoUpFlags()),
      DATABASE_URL: databaseUrl!,
      REDIS_URL: redisUrl!,
      NOVA_ENRICHMENT_QUEUE: ENRICH_QUEUE,
      NOVA_ACTION_QUEUE: ACTION_QUEUE,
      NOVA_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
      NOVA_MEDIA_FS_ROOT: join(tmpdir(), `nova-demo-e2e-${RUN}`),
      NOVA_RATE_LIMIT_PREFIX: `test:demo:${RUN}`,
    };
    app = await buildApp({ env: loadEnv(flags), ocr: new DemoPageOcr() });
    baseUrl = await app.listen({ port: 0, host: "127.0.0.1" });
    worker = startWorker({ env: loadWorkerEnv(flags), concurrency: 1 });
  });

  afterAll(async () => {
    await worker?.close();
    await app?.close();
    for (const name of [ENRICH_QUEUE, ACTION_QUEUE]) {
      const queue = new Queue(name, { connection: { url: redisUrl! } });
      await queue.obliterate({ force: true });
      await queue.close();
    }
  });

  it("seeds the synthetic account with an Atlas project, and can be run again", async () => {
    await seed();
    await seed();

    const login = await app.inject({
      method: "POST",
      url: "/v1/auth/login",
      payload: { email: EMAIL, password: PASSWORD },
    });
    inject = authedInject(app, (login.json() as { token: string }).token);

    const projects = await get<{ items: Array<{ id: string; name: string; moment_count: number }> }>(
      "/v1/projects",
    );
    expect(projects.items.map((p) => p.name).sort()).toEqual(["Atlas", "Inbox"]);
    const atlas = projects.items.find((p) => p.name === "Atlas")!;
    expect(atlas.moment_count).toBe(2);
    atlasId = atlas.id;
    expect((await get<{ items: unknown[] }>("/v1/context/moments")).items).toHaveLength(3);
  });

  it("captures the demo page: Atlas is suggested and the Spanish instruction makes a task", async () => {
    const suggest = await inject({
      method: "POST",
      url: "/v1/projects/suggest",
      payload: { intent_text: page.taskInstruction, url: PAGE_URL },
    });
    const [top] = (suggest.json() as { suggestions: Array<{ id: string; reason: string }> })
      .suggestions;
    expect(top?.id).toBe(atlasId);
    expect(top?.reason).toContain('name matches "Atlas"');

    const screen = new Jimp({ width: 1920, height: 1080, color: 0xffffffff });
    const jpeg = await screen.getBuffer(JimpMime.jpeg);
    const res = await captureDemoPage(
      page.taskInstruction,
      `data:image/jpeg;base64,${jpeg.toString("base64")}`,
    );
    expect(res.statusCode, res.body).toBe(201);
    const created = res.json() as {
      id: string;
      project_id: string;
      intent: { action_type: string; project_hint: string };
      task: { title: string } | null;
    };
    captureId = created.id;
    expect(created.project_id).toBe(atlasId);
    expect(created.intent).toMatchObject({ action_type: "create_task", project_hint: "Atlas" });
    expect(created.task?.title).toContain("presupuesto de marketing");
  });

  it("stores the capture with the fake sensitive data hidden in text and pixels", async () => {
    const moment = await get<Moment>(`/v1/context/moments/${captureId}`);
    expect(moment.redaction_state).toBe("applied");
    expect(moment.image_redaction.state).toBe("applied");
    expect(moment.image_redaction.masked).toBeGreaterThan(0);
    for (const secret of SECRETS) expect(JSON.stringify(moment)).not.toContain(secret);

    const media = await inject({ url: `/v1/media/${moment.media[0]!.id}` });
    expect(media.statusCode).toBe(200);
    const stored = await Jimp.fromBuffer(media.rawPayload);
    const brightness = (text: string) => {
      const word = OCR_WORDS.find((w) => w.text === text)!;
      return intToRGBA(
        stored.getPixelColor(Math.round((word.x0 + word.x1) / 2), Math.round((word.y0 + word.y1) / 2)),
      ).r;
    };
    for (const hidden of ["ana.demo@example.com", "4242", "0199"]) {
      expect(brightness(hidden), hidden).toBeLessThan(32);
    }
    expect(brightness("presupuesto")).toBeGreaterThan(224);
  });

  it("finds the capture by what it says and not by the sensitive data", async () => {
    expect((await search("presupuesto")).items.map((i) => i.id)).toContain(captureId);
    expect((await search("4242")).items).toEqual([]);
    expect((await search("ana.demo")).items).toEqual([]);
  });

  it("proposes an action from the second capture; approving it adds the task", async () => {
    const res = await captureDemoPage(page.approvalInstruction, null);
    expect(res.statusCode, res.body).toBe(201);
    const second = res.json() as { id: string; task: unknown };
    expect(second.task).toBeNull();

    const action = await until(
      async () =>
        (await get<{ items: Action[] }>("/v1/actions?status=proposed")).items.find(
          (a) => a.moment_id === second.id,
        ),
      "the worker to propose an action",
    );
    expect(action.project_id).toBe(atlasId);
    await until(
      async () =>
        (await get<Moment>(`/v1/context/moments/${captureId}`)).enrichment_status === "completed"
          ? true
          : undefined,
      "enrichment of the first capture",
    );

    const approve = await inject({ method: "POST", url: `/v1/actions/${action.id}/approve` });
    expect(approve.statusCode, approve.body).toBe(200);

    const tasks = (await get<{ items: Task[] }>("/v1/tasks")).items;
    for (const momentId of [captureId, second.id]) {
      expect(tasks.find((t) => t.moment_id === momentId)?.project_name).toBe("Atlas");
    }
  });

  it("closes with the audit log, an export without secrets and account deletion", async () => {
    const audit = await get<{ items: Array<{ event_type: string }> }>("/v1/audit?limit=200");
    expect(audit.items.map((i) => i.event_type)).toEqual(
      expect.arrayContaining(["capture", "action.execute", "action.approve", "enrichment.completed"]),
    );

    const exported = await inject({ url: "/v1/export/account?media=refs" });
    expect(exported.statusCode).toBe(200);
    for (const secret of SECRETS) expect(exported.body).not.toContain(secret);

    const deleted = await inject({
      method: "POST",
      url: "/v1/auth/account/delete",
      payload: { password: PASSWORD, confirm: "DELETE" },
    });
    expect(deleted.statusCode, deleted.body).toBe(200);
    expect((await inject({ url: "/v1/tasks" })).statusCode).toBe(401);
  });
});
