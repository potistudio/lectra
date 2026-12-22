import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

async function loadApp(t, path) {
  const vite = await createServer({
    root: fileURLToPath(new URL(path, import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());
  return {
    ...await vite.ssrLoadModule("/src/i18n.ts"),
    ...await vite.ssrLoadModule("/src/api/client.ts"),
  };
}

test("desktop demo keeps search, detail and summaries in sync without changing edits", async (t) => {
  const { desktopApi: api, setAppLocale, getMessages } = await loadApp(t, "../");
  const ja = getMessages("ja").demo;
  const en = getMessages("en").demo;
  const [original] = await api.listSessions();
  const id = original.session_id;
  const rev = original.current_revision_id;
  assert.equal(original.title, ja.sessionTitle);
  setAppLocale("en");
  assert.equal((await api.listSessions())[0].title, en.sessionTitle);
  const [hit] = await api.searchFulltext("AI Governance");
  assert.equal(hit.title, en.sessionTitle);
  assert.equal(hit.excerpt, en.segment1);
  assert.equal((await api.searchFulltext("audit log")).length, 1);
  assert.equal((await api.getRevision(rev)).segments[0].verbatim, en.segment1);
  assert.equal((await api.listSummaries(id))[0].markdown, en.summaryMarkdown);
  const edit = await api.saveDerivedEdit(id, rev, hit.segment_id, "Manual text");
  const generated = await api.generateLocalSummary(id, "講義要約");
  assert.ok(generated.summary.markdown.includes(en.segment2));
  setAppLocale("ja");
  assert.equal((await api.searchFulltext("AI Governance")).length, 0);
  assert.equal((await api.searchFulltext("Manual text"))[0].title, ja.sessionTitle);
  assert.equal((await api.getRevision(rev)).segments[0].verbatim, ja.segment1);
  assert.equal((await api.getRevision(edit.revision_id)).segments[0].edited, "Manual text");
  assert.equal((await api.listSummaries(id))[0].markdown, generated.summary.markdown);
  assert.equal((await api.listSummaries(id))[1].markdown, ja.summaryMarkdown);
  await api.deleteSession(id, "soft");
  setAppLocale("en");
  assert.equal((await api.listDeletedSessions())[0].title, en.sessionTitle);
  assert.equal((await api.restoreSession(id)).title, en.sessionTitle);
  await api.renameSession(id, "Manual title");
  setAppLocale("ja");
  assert.equal((await api.searchFulltext("Manual title"))[0].title, "Manual title");
});

test("web admin uses the requested locale for search and API errors", async (t) => {
  const { serverApi: api, getMessages } = await loadApp(t, "../../server/web/");
  for (const locale of ["en", "ja"]) {
    const { sessions } = api.demoSnapshot(locale);
    const title = getMessages(locale).demoSessionTitle;
    const [hit] = await api.search(title, "", false, sessions, locale);
    assert.equal(hit.title, title);
    assert.ok(hit.excerpt.includes(title));
    t.mock.method(globalThis, "fetch", async () => Response.json({ detail: "bad $&" }, { status: 400 }));
    await assert.rejects(api.search("query", "test", true, [], locale), {
      message: getMessages(locale).errors.searchFailed.replace("{detail}", () => "bad $&"),
    });
    t.mock.restoreAll();
  }
});
