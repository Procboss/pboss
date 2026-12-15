// tests/dashboard-ui.test.ts
import { describe, expect, test } from "bun:test";
import { getDashboardHTML } from "../src/dashboard-ui";

const html = getDashboardHTML();

// Extract the inline <script> block from the dashboard HTML.
const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? "";

/**
 * Extract the escapeHtml() function from the generated dashboard script
 * and evaluate it so we can unit test its behavior.
 */
function extractEscapeHtml(): (value: unknown) => string {
  const match = script.match(
    /function escapeHtml\(unsafe\)\s*\{[\s\S]*?\n\s*\}/
  );

  if (!match) {
    throw new Error("escapeHtml() not found in dashboard script");
  }

  const factory = new Function(`${match[0]}; return escapeHtml;`);
  return factory() as (value: unknown) => string;
}

/**
 * Extract renderLogs() with escapeHtml() and a minimal mock document.getElementById.
 */
function extractRenderLogs(): {
  renderLogs: (logs: unknown) => void;
  el: { innerHTML: string; scrollTop: number; scrollHeight: number };
} {
  const escapeMatch = script.match(
    /function escapeHtml\(unsafe\)\s*\{[\s\S]*?\n\s*\}/
  );
  const renderMatch = script.match(
    /function renderLogs\(logs\)\s*\{[\s\S]*?\n\}/
  );

  if (!escapeMatch) {
    throw new Error("escapeHtml() not found in dashboard script");
  }
  if (!renderMatch) {
    throw new Error("renderLogs() not found in dashboard script");
  }

  const el = { innerHTML: "", scrollTop: 0, scrollHeight: 100 };
  const mockDocument = {
    getElementById: (id: string) => (id === "log-output" ? el : null),
  };

  const factory = new Function(
    "document",
    `${escapeMatch[0]};\n${renderMatch[0]};\nreturn renderLogs;`
  );
  const renderLogs = factory(mockDocument) as (logs: unknown) => void;
  return { renderLogs, el };
}

describe("Dashboard XSS protection", () => {
  test("includes escapeHtml helper", () => {
    expect(script).toContain("function escapeHtml(unsafe)");

    expect(script).toContain('.replace(/&/g, "&amp;")');
    expect(script).toContain('.replace(/</g, "&lt;")');
    expect(script).toContain('.replace(/>/g, "&gt;")');
    expect(script).toContain('.replace(/"/g, "&quot;")');
    expect(script).toContain(".replace(/'/g, \"&#039;\")");
  });

  test("escapeHtml escapes dangerous values", () => {
    const escapeHtml = extractEscapeHtml();

    // Non-string values should be safely coerced to strings.
    expect(escapeHtml(undefined)).toBe("");
    expect(escapeHtml(null)).toBe("");
    expect(escapeHtml(0)).toBe("0");
    expect(escapeHtml(42)).toBe("42");

    // Basic HTML escaping.
    expect(escapeHtml("&")).toBe("&amp;");
    expect(escapeHtml("<")).toBe("&lt;");
    expect(escapeHtml(">")).toBe("&gt;");
    expect(escapeHtml(`"`)).toBe("&quot;");
    expect(escapeHtml(`'`)).toBe("&#039;");

    // XSS payloads.
    expect(escapeHtml("<img src=x onerror=alert(1)>")).toBe(
      "&lt;img src=x onerror=alert(1)&gt;"
    );

    expect(escapeHtml(`<script>alert("xss")</script>`)).toBe(
      "&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;"
    );

    expect(escapeHtml(`"><svg onload=alert(1)>`)).toBe(
      "&quot;&gt;&lt;svg onload=alert(1)&gt;"
    );
  });

  test("escapes process-controlled values before HTML insertion", () => {
    // Process names and statuses should be escaped before rendering.
    expect(script).toMatch(/escapeHtml\(p\.name/);
    expect(script).toMatch(/escapeHtml\(p\.status/);
  });

  test("does not embed process names inside inline JavaScript handlers", () => {
    // Unsafe old pattern should not exist.
    expect(script).not.toContain("viewLogs(${p.pm_id},'${p.name}')");
    expect(script).not.toContain('viewLogs(${p.pm_id},"${p.name}")');

    // More generic guard against putting p.name into onclick handlers.
    expect(script).not.toMatch(/onclick="[^"]*viewLogs\([^)]*p\.name/);
    expect(script).not.toMatch(
      /onclick="[^"]*viewLogs\([^)]*\$\{p\.name\}/
    );
  });

  test("uses ID-based log button handlers instead of passing names", () => {
    // viewLogs should only need the process ID.
    expect(script).toMatch(/function viewLogs\(id\)/);

    // It should safely coerce the ID to a number.
    expect(script).toContain("Number(id)");
  });

  test("log rendering escapes log lines", () => {
    // Each log line should be escaped before being inserted into HTML.
    expect(script).toMatch(/escapeHtml\(line\)/);
  });

  test("log rendering uses real newline splitting", () => {
    // The generated dashboard script should contain:
    // .split('\n')
    //
    // In this test file, we write it as "\\n" because we are matching
    // a backslash + n in the generated JavaScript source.
    expect(script).toContain(".split('\\n')");
    expect(script).toContain(".join('\\n')");

    // The old buggy version used:
    // .split('n')
    expect(script).not.toContain(".split('n')");
  });
});

describe("Dashboard log rendering", () => {
  test("renders LogItem with level 'out' including timestamp and message", () => {
    const { renderLogs, el } = extractRenderLogs();

    renderLogs([
      {
        name: "syncid",
        id: 0,
        ts: "2026-12-15T08:16:15.131Z",
        msg: "[appstart] Listening on 3000",
        level: "out",
      },
    ]);

    expect(el.innerHTML).not.toBe("");
    expect(el.innerHTML).toContain("2026-12-15T08:16:15.131Z");
    expect(el.innerHTML).toContain("[appstart] Listening on 3000");
  });

  test("renders LogItem with level 'err' wrapped in span.err", () => {
    const { renderLogs, el } = extractRenderLogs();

    renderLogs([
      {
        name: "syncid",
        id: 0,
        ts: "2026-12-15T08:16:16.000Z",
        msg: "boom\ntrace",
        level: "err",
      },
    ]);

    expect(el.innerHTML).toContain('<span class="err">');
    expect(el.innerHTML).toContain("boom");
    expect(el.innerHTML).toContain('<span class="err">trace</span>');
  });

  test("escapes XSS payloads in msg and ts", () => {
    const { renderLogs, el } = extractRenderLogs();

    renderLogs([
      {
        name: "syncid",
        id: 0,
        ts: "<img src=x onerror=alert(1)>",
        msg: '<script>alert("xss")</script>',
        level: "out",
      },
      {
        name: "syncid",
        id: 0,
        ts: '"><svg onload=alert(1)>',
        msg: "<b onclick=alert(2)>err</b>",
        level: "err",
      },
    ]);

    expect(el.innerHTML).not.toContain("<img ");
    expect(el.innerHTML).not.toContain("<script>");
    expect(el.innerHTML).not.toContain("<svg ");
    expect(el.innerHTML).not.toContain("<b ");
    expect(el.innerHTML).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(el.innerHTML).toContain(
      "&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;"
    );
    expect(el.innerHTML).toContain("&quot;&gt;&lt;svg onload=alert(1)&gt;");
    expect(el.innerHTML).toContain("&lt;b onclick=alert(2)&gt;err&lt;/b&gt;");
  });

  test("renders empty state for empty array", () => {
    const { renderLogs, el } = extractRenderLogs();

    renderLogs([]);

    expect(el.innerHTML).toBe(
      '<div class="empty-state">No logs available</div>'
    );
  });

  test("still renders legacy { out, err } log objects", () => {
    const { renderLogs, el } = extractRenderLogs();

    renderLogs([
      {
        out: "[2026-12-15T08:00:00.000Z] started\nready",
        err: "warn\nfatal",
      },
    ]);

    expect(el.innerHTML).toContain(
      '<span class="timestamp">[2026-12-15T08:00:00.000Z]</span> started'
    );
    expect(el.innerHTML).toContain("ready");
    expect(el.innerHTML).toContain('<span class="err">warn</span>');
    expect(el.innerHTML).toContain('<span class="err">fatal</span>');
  });
});
