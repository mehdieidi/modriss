// Run with a local backend: node apps/frontend/tests/project-transfer.live.mjs
import assert from "node:assert/strict";
import { createServer, request as proxyRequest } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, relative, resolve } from "node:path";
import { chromium } from "../../landing/node_modules/playwright/index.mjs";

const sourceBackend = process.env.PROJECT_TRANSFER_BACKEND_URL || "http://127.0.0.1:8080";
const targetBackend = process.env.PROJECT_TRANSFER_TARGET_BACKEND_URL || sourceBackend;
const root = resolve("apps/frontend");
const contentTypes = {
  ".css": "text/css",
  ".html": "text/html",
  ".js": "text/javascript",
  ".json": "application/json",
  ".mjs": "text/javascript",
  ".svg": "image/svg+xml",
};
async function serveEditor(backend) {
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://localhost");
    if (url.pathname.startsWith("/api/")) {
      const upstream = proxyRequest(new URL(request.url, backend), {
        method: request.method,
        headers: request.headers,
      }, (reply) => {
        response.writeHead(reply.statusCode, reply.headers);
        reply.pipe(response);
      });
      upstream.on("error", () => response.writeHead(502).end());
      request.pipe(upstream);
      return;
    }
    try {
      const path = resolve(root, url.pathname === "/" ? "index.html" : `.${url.pathname}`);
      if (relative(root, path).startsWith("..")) return response.writeHead(403).end();
      response.setHeader("Content-Type", contentTypes[extname(path)] || "application/octet-stream");
      response.end(await readFile(path));
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

async function api(backend, path, { token, method = "GET", body } = {}) {
  const response = await fetch(`${backend}/api${path}`, {
    method,
    headers: {
      ...(token ? { "X-Auth-Token": token } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  assert.ok(response.ok, `${method} ${path} returned ${response.status}`);
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

const sourceEditor = await serveEditor(sourceBackend);
const targetEditor = targetBackend === sourceBackend ? sourceEditor : await serveEditor(targetBackend);
const temporary = await mkdtemp(join(tmpdir(), "modriss-project-transfer-"));
let browser;
let source;
let target;
let project;
try {
  source = await api(sourceBackend, "/auth/guest", { method: "POST" });
  target = await api(targetBackend, "/auth/guest", { method: "POST" });
  project = await api(sourceBackend, "/projects", {
    token: source.token,
    method: "POST",
    body: { name: "Browser archive", description: "Cross-account browser test" },
  });
  const model = await api(sourceBackend, "/cim", {
    token: source.token,
    method: "POST",
    body: {
      projectId: project.id,
      name: "Browser model",
      model: { eClass: "CIMModel", name: "Browser model" },
    },
  });
  await api(sourceBackend, `/projects/${project.id}`, {
    token: source.token,
    method: "PUT",
    body: { name: project.name, description: project.description, activeModelIds: { cim: model.id } },
  });

  browser = await chromium.launch({ headless: true });
  const openEditor = async (editor, account, projectId) => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    await page.addInitScript(({ token, userId, projectId }) => {
      localStorage.setItem("modriss.authToken", token);
      localStorage.setItem("modriss.editorTutorial:guest", JSON.stringify({ completed: true }));
      if (projectId) localStorage.setItem(`modriss.lastProjectId:${userId.toLowerCase()}`, projectId);
    }, { token: account.token, userId: account.user.id, projectId });
    await page.goto(editor);
    return page;
  };
  const sourcePage = await openEditor(sourceEditor.url, source, project.id);
  await sourcePage.locator("#projectLabel").filter({ hasText: project.name }).waitFor({ state: "attached" });
  await sourcePage.locator("#fileBtn").click();
  assert.equal(await sourcePage.getByRole("button", { name: "Export Model", exact: false }).isVisible(), true);
  assert.equal(await sourcePage.getByRole("button", { name: "Import Model", exact: false }).isVisible(), true);
  const [download] = await Promise.all([
    sourcePage.waitForEvent("download"),
    sourcePage.getByRole("button", { name: "Export Project", exact: true }).click(),
  ]);
  assert.equal(download.suggestedFilename(), "Browser-archive.zip");
  const zipPath = join(temporary, download.suggestedFilename());
  await download.saveAs(zipPath);

  const targetPage = await openEditor(targetEditor.url, target);
  const importButton = targetPage.getByRole("button", { name: "Import Project ZIP", exact: true });
  const pickProject = async (file) => {
    const [chooser] = await Promise.all([targetPage.waitForEvent("filechooser"), importButton.click()]);
    await chooser.setFiles(file);
  };
  await pickProject({ name: "broken.zip", mimeType: "application/zip", buffer: Buffer.from("broken") });
  await targetPage.locator("#projectCreateStatus").filter({ hasText: "Choose a valid MODRISS project ZIP" }).waitFor();
  await pickProject(zipPath);
  await targetPage.locator("#projectOverlay").waitFor({ state: "hidden" });
  await targetPage.locator("#projectLabel").filter({ hasText: project.name }).waitFor({ state: "attached" });
  const [copy] = await api(targetBackend, "/projects", { token: target.token });
  assert.notEqual(copy.id, project.id);
  assert.equal(copy.ownerUserId, target.user.id);
  assert.equal(copy.description, project.description);
  assert.notEqual(copy.activeModelIds.cim, model.id);
  const copiedModel = await api(targetBackend, `/cim/${copy.activeModelIds.cim}`, { token: target.token });
  assert.equal(copiedModel.name, "Browser model");
  console.log("The editor exported a ZIP and opened its imported copy under another account.");
} finally {
  await browser?.close();
  await Promise.allSettled([
    source && project && api(sourceBackend, `/projects/${project.id}`, { token: source.token, method: "DELETE" }),
    target && api(targetBackend, "/projects", { token: target.token }).then((projects) =>
      Promise.all(projects.map(({ id }) =>
        api(targetBackend, `/projects/${id}`, { token: target.token, method: "DELETE" })))),
  ]);
  await rm(temporary, { recursive: true, force: true });
  sourceEditor.server.close();
  if (targetEditor !== sourceEditor) targetEditor.server.close();
}
