// The maps suite's file boundary, driven through the real tool handlers (#296, #298): reads AND the
// analysis file analyze_battlemap writes must stay inside the asset dir, links included.
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import sharp from "sharp";
import { FakeMcpServer } from "./harness.js";

vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    messages = { create: async () => ({ content: [{ type: "text", text: '{"walls":[],"openings":[]}' }] }) };
  },
}));

const root = fs.mkdtempSync(path.join(os.tmpdir(), "r20-assets-"));
const assets = path.join(root, "assets");
const outside = path.join(root, "outside");
const server = new FakeMcpServer();
const oldAssetDir = process.env.ROLL20_ASSET_DIR;
const oldCwd = process.cwd();

async function call(name: string, args: Record<string, unknown>) {
  const res = await server.handlers.get(name)!.handler(args);
  return JSON.parse(res.content[0].text) as Record<string, unknown>;
}
const analyze = (imagePath: string) =>
  call("analyze_battlemap", { imagePath, pipeline: "two-pass", maxDimensionPx: 1000, abortIfTokensExceed: 50_000, knownGridSizePx: 70 });

const strays = () => fs.readdirSync(root, { recursive: true }).map(String).filter((f) => f.endsWith(".analysis.json"));

beforeAll(async () => {
  for (const d of [assets, path.join(assets, "sub"), outside, path.join(root, "cwd", "sub")]) fs.mkdirSync(d, { recursive: true });
  const png = await sharp({ create: { width: 280, height: 280, channels: 3, background: "#888" } }).png().toBuffer();
  for (const f of [path.join(assets, "map.png"), path.join(assets, "sub", "map.png"), path.join(outside, "secret.png")]) fs.writeFileSync(f, png);
  // A junction needs no elevation on Windows; elsewhere the type argument is ignored.
  fs.symlinkSync(outside, path.join(assets, "link"), "junction");

  process.env.ROLL20_ASSET_DIR = assets;
  // The server's cwd is not the asset dir. `cwd/sub` exists so a cwd-relative write would succeed.
  process.chdir(path.join(root, "cwd"));
  vi.resetModules();
  const { registerMapTools } = await import("../src/tools/maps.js");
  const { registerVisionTools } = await import("../src/tools/vision.js");
  const { registerBatchTools } = await import("../src/tools/batch.js");
  for (const register of [registerMapTools, registerVisionTools, registerBatchTools]) register(server as never);
});

beforeEach(() => { for (const f of strays()) fs.rmSync(path.join(root, f), { recursive: true }); });

afterAll(() => {
  process.chdir(oldCwd);
  if (oldAssetDir === undefined) delete process.env.ROLL20_ASSET_DIR;
  else process.env.ROLL20_ASSET_DIR = oldAssetDir;
  fs.rmSync(root, { recursive: true, force: true });
});

describe("analyze_battlemap saves beside the image it read (#296)", () => {
  it.each([
    ["map.png", "map.analysis.json"],
    ["sub/map.png", path.join("sub", "map.analysis.json")],
    ["../assets/map.png", "map.analysis.json"],
  ])("%s", async (input, expected) => {
    const out = await analyze(input);
    expect(strays()).toEqual([path.join("assets", expected)]);
    expect(out.savedTo).toBe(path.join(assets, expected));
  });

  it("reports a failed save and still returns the analysis", async () => {
    fs.mkdirSync(path.join(assets, "map.analysis.json"));
    const out = await analyze("map.png");
    expect(out.savedTo).toBeNull();
    expect(out.saveError).toMatch(/EISDIR|EPERM|EACCES/);
    expect(out.walls).toEqual([]);
  });
});

describe("a link inside the asset dir does not lead out of it (#298)", () => {
  it.each(["existing", "missing"])("analyze_battlemap refuses to save through a link to an %s target", async (kind) => {
    const target = path.join(outside, `${kind}-target`);
    if (kind === "existing") fs.mkdirSync(target);
    const link = path.join(assets, "map.analysis.json");
    fs.symlinkSync(target, link, "junction");
    try {
      const out = await analyze("map.png");
      expect(out.savedTo).toBeNull();
      expect(out.saveError).toMatch(kind === "existing" ? /escapes the asset directory/i : /ENOENT/);
      expect(fs.existsSync(target)).toBe(kind === "existing");
    } finally {
      fs.unlinkSync(link);
    }
  });
  it("import_map_file refuses", async () => {
    await expect(call("import_map_file", { imagePath: "link/secret.png" })).rejects.toThrow(/escapes the asset directory/i);
  });
  it("analyze_battlemap refuses", async () => {
    await expect(analyze("link/secret.png")).rejects.toThrow(/escapes the asset directory/i);
  });
  it("batch_import_maps refuses the folder", async () => {
    const out = await call("batch_import_maps", { folderPath: "link", wallMode: "none", dryRun: true });
    expect(out.error).toMatch(/escapes the asset directory/i);
  });
  it("still reads a real file", async () => {
    expect((await call("import_map_file", { imagePath: "sub/map.png" })).mediaType).toBe("image/png");
  });
});
