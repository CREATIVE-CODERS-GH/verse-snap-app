import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Guards for the Stitch "04 — Home Screen" rebuild: navigation, onboarding, analytics and the
// token layer must stay intact. (Visual checks are done in a real browser.)
const read = (file: string) => readFileSync(join(process.cwd(), file), "utf8");

describe("Home screen", () => {
  const home = read("src/routes/index.tsx");

  it("links the three action cards to voice, scan and search", () => {
    expect(home).toMatch(/to="\/voice"[\s\S]*?title="Say a Verse"/);
    expect(home).toMatch(/to="\/scan"[\s\S]*?title="Snap a Verse"/);
    expect(home).toMatch(/to="\/search"[\s\S]*?title="Search the Bible"/);
  });

  it("keeps the onboarding gate and analytics, with Settings only in the bottom tabs", () => {
    expect(home).not.toContain('to="/settings"');
    expect(home).not.toContain("GearIcon");
    expect(home).toContain("hasCompletedOnboarding()");
    expect(home).toContain('trackEvent("app_open")');
    expect(home).toContain('trackEvent("onboarding_completed")');
  });

  it("uses the Stitch frame and does not render Continue reading or Recent", () => {
    expect(home).toContain('variant="stitch"');
    expect(home).not.toMatch(/ContinueReadingCard|RecentVerses|listHistory/);
  });

  it("keeps the previous Home sections available for later placement", () => {
    const sections = read("src/components/home-sections.tsx");
    expect(sections).toContain("export function ContinueReadingCard");
    expect(sections).toContain("export function RecentVerses");
    expect(sections).toContain("library.listHistory(4, user?.id)");
  });

  it("does not touch search, auth or database code", () => {
    for (const file of ["src/routes/index.tsx", "src/components/action-card.tsx"]) {
      expect(read(file)).not.toMatch(/supabase|searchScripture|bibleService|allowPaidSearch/);
    }
  });
});

describe("shared tab bar", () => {
  const nav = read("src/components/bottom-nav.tsx");

  it("has the four tabs in order: Home, Bible, Saved, Profile", () => {
    const labels = [...nav.matchAll(/<span className=\{LABEL_CLASS\}>(\w+)<\/span>/g)].map(
      (match) => match[1],
    );
    expect([...labels].sort()).toEqual(["Bible", "Home", "Profile", "Saved"]);
    expect(nav).toContain("grid-cols-4");
    const bar = nav.slice(nav.indexOf("export function BottomNav"));
    expect(bar.indexOf('to="/"')).toBeLessThan(bar.indexOf("<BibleTab />"));
    expect(bar.indexOf("<BibleTab />")).toBeLessThan(bar.indexOf('to="/saved"'));
    expect(bar.indexOf('to="/saved"')).toBeLessThan(bar.indexOf("<ProfileTab />"));
  });

  it("moves History into Profile: no History tab, and Profile stays active on History", () => {
    expect(nav).not.toContain('to="/history"');
    expect(nav).toContain('to="/settings"');
    expect(nav).toMatch(/\(settings\|history\)/);
  });

  it("keeps the Bible tab opening the last-read chapter", () => {
    expect(nav).toContain("getLastRead()");
    expect(nav).toContain('"/chapter/$translation/$book/$chapter"');
  });
});

describe("design tokens (one brand colour system)", () => {
  const css = read("src/styles.css");

  it("adds the Stitch fonts and light tokens without replacing the app tokens", () => {
    expect(css).toContain('--font-display: "Playfair Display"');
    expect(css).toContain('--font-stitch: "Inter"');
    // The warm Stitch tokens are aliases of the brand palette.
    expect(css).toContain("--brand-primary: #1f5f4a;");
    expect(css).toContain("--brand-canvas: #ffffff;");
    expect(css).toContain("--vs-primary: var(--brand-primary);");
    expect(css).toContain("--vs-bg: var(--brand-canvas);");
    expect(css).toContain('--font-serif: "Source Serif 4"');
    expect(css).toContain('--font-sans: "Libre Franklin"');
  });

  it("defines light and dark themes and keeps the highlight tones separate", () => {
    expect(css.split("--brand-canvas:").length).toBe(3); // light + dark
    for (const tone of ["amber", "sage", "sky", "rose", "lilac"]) {
      expect(css.split(`--hl-${tone}:`).length, tone).toBe(3);
    }
  });
});
