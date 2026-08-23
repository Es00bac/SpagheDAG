import crypto from "node:crypto";
import fs from "node:fs";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";

const VIEWPORT = { width: 1280, height: 800 };
const SESSION_IDLE_MS = 8 * 60 * 60 * 1000;
const MAX_PAGE_TEXT = 20_000;

interface BrowserRecord {
  id: string;
  context: BrowserContext;
  page: Page;
  lastActivityAt: number;
  selectedElement?: BrowserElementContext;
  console: BrowserConsoleEntry[];
  viewport: { width: number; height: number };
}

export interface BrowserElementContext {
  tagName: string;
  role?: string;
  text: string;
  title?: string;
  ariaLabel?: string;
  selector: string;
  safeHtml: string;
  bounds: { x: number; y: number; width: number; height: number };
  attributes: Record<string, string>;
}

export interface BrowserConsoleEntry {
  type: string;
  text: string;
  ts: number;
}

export interface BrowserSnapshot {
  id: string;
  url: string;
  title: string;
  screenshot: string;
  viewport: { width: number; height: number };
  text: string;
  canGoBack: boolean;
  canGoForward: boolean;
  selectedElement?: BrowserElementContext;
  console: BrowserConsoleEntry[];
}

export type BrowserAction =
  | { type: "click"; x: number; y: number; button?: "left" | "middle" | "right" }
  | { type: "double-click"; x: number; y: number }
  | { type: "type"; text: string }
  | { type: "key"; key: string }
  | { type: "scroll"; deltaX?: number; deltaY: number }
  | { type: "back" }
  | { type: "forward" }
  | { type: "reload" }
  | { type: "inspect"; x: number; y: number }
  | { type: "resize"; width: number; height: number };

function browserExecutable(): string | undefined {
  const configured = process.env.SPAGHEDAG_BROWSER_EXECUTABLE;
  const candidates = [
    configured,
    "/usr/bin/google-chrome-stable",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter((candidate): candidate is string => Boolean(candidate));
  return candidates.find((candidate) => fs.existsSync(candidate));
}

export function normalizeBrowserUrl(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new Error("A URL is required");
  const withScheme = /^[a-z][a-z\d+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const parsed = new URL(withScheme);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only http:// and https:// URLs can be opened");
  }
  return parsed.toString();
}

export class BrowserManager {
  private browser?: Browser;
  private launching?: Promise<Browser>;
  private readonly sessions = new Map<string, BrowserRecord>();
  private readonly cleanupTimer: NodeJS.Timeout;

  constructor() {
    this.cleanupTimer = setInterval(() => void this.cleanupIdle(), 60_000);
    this.cleanupTimer.unref();
  }

  async create(url?: string): Promise<BrowserSnapshot> {
    const browser = await this.ensureBrowser();
    const context = await browser.newContext({
      viewport: VIEWPORT,
      deviceScaleFactor: 1,
      colorScheme: "dark",
      ignoreHTTPSErrors: true,
      acceptDownloads: false,
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    page.setDefaultNavigationTimeout(30_000);
    page.on("dialog", (dialog) => void dialog.dismiss().catch(() => undefined));
    const record: BrowserRecord = {
      id: crypto.randomUUID(),
      context,
      page,
      lastActivityAt: Date.now(),
      console: [],
      viewport: { ...VIEWPORT },
    };
    const log = (type: string, text: string): void => {
      record.console.push({ type, text: text.slice(0, 4_000), ts: Date.now() });
      if (record.console.length > 200) record.console.splice(0, record.console.length - 200);
    };
    page.on("console", (message) => log(message.type(), message.text()));
    page.on("pageerror", (error) => log("pageerror", error.message));
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) record.selectedElement = undefined;
    });
    this.sessions.set(record.id, record);
    try {
      if (url?.trim()) await this.navigate(record.id, url);
      else await page.setContent(
        "<!doctype html><title>New browser session</title><style>body{margin:0;background:#111;color:#ddd;font:16px system-ui;display:grid;place-items:center;height:100vh}main{text-align:center}p{color:#888}</style><main><h1>Browser ready</h1><p>Enter an address above to navigate.</p></main>",
      );
      return await this.snapshot(record.id);
    } catch (error) {
      await this.close(record.id);
      throw error;
    }
  }

  async snapshot(id: string): Promise<BrowserSnapshot> {
    const record = this.get(id);
    record.lastActivityAt = Date.now();
    const [title, screenshot, text, backLength] = await Promise.all([
      record.page.title().catch(() => ""),
      record.page.screenshot({ type: "jpeg", quality: 78 }).then((buffer) => buffer.toString("base64")),
      record.page.locator("body").innerText({ timeout: 2_000 }).catch(() => ""),
      record.page.evaluate(() => (
        globalThis as unknown as { history: { length: number } }
      ).history.length).catch(() => 1),
    ]);
    return {
      id,
      url: record.page.url(),
      title,
      screenshot: `data:image/jpeg;base64,${screenshot}`,
      viewport: { ...record.viewport },
      text: text.slice(0, MAX_PAGE_TEXT),
      canGoBack: backLength > 1,
      canGoForward: true,
      ...(record.selectedElement ? { selectedElement: record.selectedElement } : {}),
      console: record.console.slice(-100),
    };
  }

  async navigate(id: string, url: string): Promise<BrowserSnapshot> {
    const record = this.get(id);
    record.lastActivityAt = Date.now();
    record.selectedElement = undefined;
    await record.page.goto(normalizeBrowserUrl(url), { waitUntil: "domcontentloaded" });
    return await this.snapshot(id);
  }

  async act(id: string, action: BrowserAction): Promise<BrowserSnapshot> {
    const record = this.get(id);
    record.lastActivityAt = Date.now();
    // Resizing is a presentation change, not a new page interaction. Keep the
    // inspected element selected while the devtools drawer changes the viewport.
    if (action.type !== "inspect" && action.type !== "resize") record.selectedElement = undefined;
    switch (action.type) {
      case "click":
        await record.page.mouse.click(
          this.coordinate(action.x, record.viewport.width),
          this.coordinate(action.y, record.viewport.height),
          { button: action.button ?? "left" },
        );
        break;
      case "double-click":
        await record.page.mouse.dblclick(
          this.coordinate(action.x, record.viewport.width),
          this.coordinate(action.y, record.viewport.height),
        );
        break;
      case "type":
        if (action.text.length > 256 * 1024) throw new Error("Browser text input is too large");
        await record.page.keyboard.insertText(action.text);
        break;
      case "key":
        if (!action.key || action.key.length > 80) throw new Error("Invalid browser key");
        await record.page.keyboard.press(action.key);
        break;
      case "scroll":
        await record.page.mouse.wheel(
          Math.max(-100_000, Math.min(100_000, action.deltaX ?? 0)),
          Math.max(-100_000, Math.min(100_000, action.deltaY)),
        );
        break;
      case "back":
        await record.page.goBack({ waitUntil: "domcontentloaded" }).catch(() => null);
        break;
      case "forward":
        await record.page.goForward({ waitUntil: "domcontentloaded" }).catch(() => null);
        break;
      case "reload":
        await record.page.reload({ waitUntil: "domcontentloaded" });
        break;
      case "inspect":
        record.selectedElement = await this.inspect(
          record.page,
          this.coordinate(action.x, record.viewport.width),
          this.coordinate(action.y, record.viewport.height),
        );
        break;
      case "resize": {
        const width = Math.max(480, Math.min(1_920, Math.round(action.width)));
        const height = Math.max(320, Math.min(1_600, Math.round(action.height)));
        if (!Number.isFinite(width) || !Number.isFinite(height)) throw new Error("Invalid browser viewport size");
        record.viewport = { width, height };
        await record.page.setViewportSize(record.viewport);
        if (record.selectedElement) {
          const bounds = await record.page
            .locator(record.selectedElement.selector)
            .first()
            .boundingBox()
            .catch(() => null);
          if (bounds) record.selectedElement = { ...record.selectedElement, bounds };
          else record.selectedElement = undefined;
        }
        break;
      }
    }
    await record.page.waitForTimeout(120);
    return await this.snapshot(id);
  }

  async close(id: string): Promise<boolean> {
    const record = this.sessions.get(id);
    if (!record) return false;
    this.sessions.delete(id);
    await record.context.close().catch(() => undefined);
    return true;
  }

  async shutdown(): Promise<void> {
    clearInterval(this.cleanupTimer);
    const contexts = [...this.sessions.values()].map((record) => record.context.close().catch(() => undefined));
    this.sessions.clear();
    await Promise.all(contexts);
    await this.browser?.close().catch(() => undefined);
    this.browser = undefined;
    this.launching = undefined;
  }

  private async ensureBrowser(): Promise<Browser> {
    if (this.browser?.isConnected()) return this.browser;
    if (this.launching) return await this.launching;
    const executablePath = browserExecutable();
    this.launching = chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
      args: ["--disable-dev-shm-usage"],
    });
    try {
      const browser = await this.launching;
      this.browser = browser;
      browser.once("disconnected", () => {
        if (this.browser === browser) this.browser = undefined;
        this.sessions.clear();
      });
      return browser;
    } finally {
      this.launching = undefined;
    }
  }

  private get(id: string): BrowserRecord {
    const record = this.sessions.get(id);
    if (!record) throw new Error(`Unknown browser session: ${id}`);
    return record;
  }

  private coordinate(value: number, maximum: number): number {
    if (!Number.isFinite(value)) throw new Error("Invalid browser coordinate");
    return Math.max(0, Math.min(maximum - 1, value));
  }

  private async inspect(page: Page, x: number, y: number): Promise<BrowserElementContext> {
    const selected = await page.evaluate(({ x: clientX, y: clientY }) => {
      const element = document.elementFromPoint(clientX, clientY);
      if (!(element instanceof HTMLElement)) throw new Error("No inspectable element at that point");
      const rect = element.getBoundingClientRect();
      const escape = (value: string): string => value.replace(/[&<>\"']/g, (character) => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        "\"": "&quot;",
        "'": "&#39;",
      })[character] ?? character);
      const selectorFor = (target: HTMLElement): string => {
        if (target.id) return `#${CSS.escape(target.id)}`;
        const testId = target.getAttribute("data-testid");
        if (testId) return `[data-testid="${CSS.escape(testId)}"]`;
        const parts: string[] = [];
        let current: HTMLElement | null = target;
        while (current && current !== document.body && parts.length < 5) {
          let part = current.tagName.toLowerCase();
          const parentElement: HTMLElement | null = current.parentElement;
          if (parentElement) {
            const siblings = Array.from(parentElement.children).filter((candidate) => candidate.tagName === current!.tagName);
            if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(current) + 1})`;
          }
          parts.unshift(part);
          current = parentElement;
        }
        return parts.join(" > ") || target.tagName.toLowerCase();
      };
      const allowed = new Set(["id", "class", "name", "type", "role", "href", "placeholder", "title", "alt", "data-testid"]);
      const attributes: Record<string, string> = {};
      for (const attribute of Array.from(element.attributes)) {
        if (allowed.has(attribute.name) || attribute.name.startsWith("aria-")) {
          attributes[attribute.name] = attribute.value.slice(0, 300);
        }
      }
      const attributeText = Object.entries(attributes)
        .map(([name, value]) => ` ${name}="${escape(value)}"`)
        .join("");
      const text = (element.innerText || element.textContent || "").trim().replace(/\s+/g, " ").slice(0, 1_000);
      const tagName = element.tagName.toLowerCase();
      return {
        tagName,
        role: element.getAttribute("role") || undefined,
        text,
        title: element.getAttribute("title") || undefined,
        ariaLabel: element.getAttribute("aria-label") || undefined,
        selector: selectorFor(element),
        safeHtml: `<${tagName}${attributeText}>${escape(text.slice(0, 500))}</${tagName}>`,
        bounds: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
        attributes,
      };
    }, { x, y });
    return selected;
  }

  private async cleanupIdle(): Promise<void> {
    const cutoff = Date.now() - SESSION_IDLE_MS;
    for (const [id, record] of this.sessions) {
      if (record.lastActivityAt < cutoff) await this.close(id);
    }
  }
}

export const browserManager = new BrowserManager();
