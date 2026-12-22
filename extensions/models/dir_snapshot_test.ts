/**
 * Tests for @puddleworks/dir-snapshot.
 *
 * Run with the "Test it" command in README.md.
 *
 * @module
 */
import {
  assertEquals,
  assertMatch,
  assertRejects,
} from "jsr:@std/assert@1.0.19";
import { assertSpyCallArgs, stub } from "jsr:@std/testing@1.0.21/mock";
import {
  behaviour,
  type GlobalArgs,
  GlobalArgsSchema,
  model,
  ResultSchema,
  RunArgsSchema,
} from "./dir_snapshot.ts";
import { parse as parseYaml } from "jsr:@std/yaml@1";

/** Values for the required inputs. */
const REQUIRED = { name: "example" };

/**
 * Placeholders that only need to pass the schema: these tests stub `run`.
 * Tests of the real behaviour call `run` with working settings of their own.
 */
const SETTINGS: GlobalArgs = {
  directories: "example",
  leaveOut: "example",
  checksums: "example",
};

Deno.test("model type matches the app spec", () => {
  assertEquals(model.type, "@puddleworks/dir-snapshot");
});

Deno.test("run arguments are exactly the specification inputs", () => {
  assertEquals(Object.keys(RunArgsSchema.shape).sort(), ["from", "name", "to"]);
});

Deno.test("run arguments apply the specification defaults", () => {
  assertEquals(RunArgsSchema.parse(REQUIRED), { ...REQUIRED, from: 0, to: 0 });
});

Deno.test("run arguments require name", () => {
  assertEquals(
    RunArgsSchema.safeParse({ ...REQUIRED, name: undefined }).success,
    false,
  );
});

Deno.test("run arguments reject values of the wrong type", () => {
  const wrong: Array<[string, unknown]> = [
    ["name", 1],
    ["from", 1.5],
    ["to", 1.5],
  ];
  for (const [name, value] of wrong) {
    assertEquals(
      RunArgsSchema.safeParse({ ...REQUIRED, [name]: value }).success,
      false,
      name,
    );
  }
});

Deno.test("every setting must be set", () => {
  assertEquals(GlobalArgsSchema.safeParse({}).success, false);
  assertEquals(GlobalArgsSchema.safeParse(SETTINGS).success, true);
});

Deno.test("run writes one result resource with the arguments it ran with", async () => {
  using runStub = stub(behaviour, "run", () => Promise.resolve([]));
  const args = RunArgsSchema.parse(REQUIRED);
  const writes: Array<{ specName: string; data: Record<string, unknown> }> = [];
  const out = await model.methods.run.execute(args, {
    globalArgs: SETTINGS,
    writeResource: (specName, name, data) => {
      writes.push({ specName, data });
      return Promise.resolve({ name });
    },
  });
  assertEquals(out.dataHandles.length, 1);
  assertSpyCallArgs(runStub, 0, [args, SETTINGS]);
  assertEquals(writes.length, 1);
  assertEquals(writes[0].specName, "result");
  assertEquals(writes[0].data.args, args);
  assertEquals(ResultSchema.safeParse(writes[0].data).success, true);
});

// ---------------------------------------------------------------------------
// The behaviour, through `execute`, on a temp directory and a store in memory.
// ---------------------------------------------------------------------------

const NOTHING = "Nothing changed since the last snapshot.";

/** A swamp data store in memory, with the context `execute` gets. */
function store(settings: Partial<GlobalArgs> & { directories: string }) {
  const data = new Map<string, string>();
  const order: string[] = [];
  const save = (spec: string, name: string, text: string) => {
    data.set(name, text);
    order.push(`${spec}:${name}`);
    return Promise.resolve({ name });
  };
  const context = {
    globalArgs: GlobalArgsSchema.parse({ checksums: "on", ...settings }),
    modelType: "@puddleworks/dir-snapshot",
    modelId: "model-1",
    writeResource: (
      spec: string,
      name: string,
      value: Record<string, unknown>,
    ) => save(spec, name, JSON.stringify(value)),
    createFileWriter: (spec: string, name: string) => ({
      writeText: (text: string) => save(spec, name, text),
    }),
    dataRepository: {
      getContent: (_type: unknown, _id: string, name: string) => {
        const text = data.get(name);
        return Promise.resolve(
          text === undefined ? null : new TextEncoder().encode(text),
        );
      },
    },
  };
  /** Runs once and gives the result as it was written. */
  const go = async (name = "vault", from = 0, to = 0) => {
    await model.methods.run.execute({ name, from, to }, context);
    const result = JSON.parse(data.get("result")!);
    assertEquals(ResultSchema.safeParse(result).success, true);
    return result as {
      text: string;
      items: { text: string; changes: unknown }[];
      comparison: Record<string, unknown> | null;
    };
  };
  const snapshots = () =>
    [...data.keys()].filter((k) => k.startsWith("snapshot-")).sort();
  return { data, order, context, go, snapshots };
}

/** Runs `body` with a temp directory that is removed afterwards. */
async function withDir(body: (dir: string) => Promise<void>) {
  const dir = await Deno.makeTempDir({ prefix: "dir-snapshot-test-" });
  try {
    await body(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

/** Writes a file, making its folders. */
async function put(dir: string, path: string, text = path) {
  const full = `${dir}/${path}`;
  await Deno.mkdir(full.slice(0, full.lastIndexOf("/")), { recursive: true });
  await Deno.writeTextFile(full, text);
}

/** The answer's lines after the first one, which carries the times. */
const lines = (r: { text: string }) => r.text.split("\n").slice(1);
/** The answer's first line up to "since". */
const counts = (r: { text: string }) => r.text.split(" since ")[0];
/** The paths in a stored snapshot. */
const paths = (s: ReturnType<typeof store>, name: string) =>
  (JSON.parse(s.data.get(name)!).files as { path: string }[]).map((f) =>
    f.path
  );

Deno.test("AC1: files added, removed and changed between two runs are listed with counts, and both snapshots kept", async () => {
  await withDir(async (dir) => {
    const s = store({ directories: `vault=${dir}` });
    await put(dir, "same.md");
    await put(dir, "gone.md");
    await put(dir, "notes/edit.md", "one");
    await s.go();
    await Deno.remove(`${dir}/gone.md`);
    await put(dir, "notes/edit.md", "longer");
    await put(dir, "new.md");
    const r = await s.go();
    assertEquals(
      counts(r),
      "vault: 1 added, 1 removed, 1 changed, 0 moved",
    );
    assertMatch(
      r.text,
      /since snapshot 1 \(\d{4}-\d\d-\d\d \d\d:\d\d UTC\)\.\n/,
    );
    assertEquals(lines(r)[0], "Added: new.md");
    assertEquals(lines(r)[1], "Removed: gone.md");
    assertMatch(
      lines(r)[2],
      /^Changed: notes\/edit\.md \(size, (time, )?checksum\)$/,
    );
    assertEquals(lines(r).length, 3);
    assertEquals(r.items.length, 1);
    assertEquals(r.items[0].text, r.text);
    const c = r.comparison as Record<string, { number: number }>;
    assertEquals([c.older.number, c.newer.number], [1, 2]);
    assertEquals(s.snapshots(), ["snapshot-vault-1", "snapshot-vault-2"]);
  });
});

Deno.test("AC2: the first run says there is no earlier snapshot and records this one", async () => {
  await withDir(async (dir) => {
    const s = store({ directories: `vault=${dir}` });
    await put(dir, "a.md");
    const r = await s.go();
    assertEquals(
      r.text,
      "There is no earlier snapshot of vault to compare with. Recorded this one as snapshot 1 (1 file).",
    );
    assertEquals(r.items.map((i) => i.text), [r.text]);
    assertEquals(r.comparison, null);
    assertEquals(s.snapshots(), ["snapshot-vault-1"]);
  });
});

Deno.test("AC3: with checksums a renamed file is moved, and neither added nor removed", async () => {
  await withDir(async (dir) => {
    const s = store({ directories: `vault=${dir}` });
    await put(dir, "old.md", "text");
    await s.go();
    await Deno.mkdir(`${dir}/sub`);
    await Deno.rename(`${dir}/old.md`, `${dir}/sub/new.md`);
    const r = await s.go();
    assertEquals(counts(r), "vault: 0 added, 0 removed, 0 changed, 1 moved");
    assertEquals(lines(r), ["Moved: old.md -> sub/new.md"]);
  });
});

Deno.test("AC3: identical files moved are paired once each, the same file name first", async () => {
  await withDir(async (dir) => {
    const s = store({ directories: `vault=${dir}` });
    await put(dir, "one/a.md", "same");
    await put(dir, "one/b.md", "same");
    await s.go();
    await Deno.mkdir(`${dir}/two`);
    await Deno.rename(`${dir}/one/b.md`, `${dir}/two/b.md`);
    await Deno.rename(`${dir}/one/a.md`, `${dir}/two/c.md`);
    await put(dir, "two/d.md", "same");
    const r = await s.go();
    assertEquals(counts(r), "vault: 1 added, 0 removed, 0 changed, 2 moved");
    assertEquals(lines(r), [
      "Added: two/d.md",
      "Moved: one/b.md -> two/b.md",
      "Moved: one/a.md -> two/c.md",
    ]);
  });
});

Deno.test("AC3: a copy is added, not moved", async () => {
  await withDir(async (dir) => {
    const s = store({ directories: `vault=${dir}` });
    await put(dir, "a.md", "text");
    await s.go();
    await put(dir, "b.md", "text");
    assertEquals(lines(await s.go()), ["Added: b.md"]);
  });
});

Deno.test("AC3: without checksums a rename is added and removed, and moved is not counted", async () => {
  await withDir(async (dir) => {
    const off = store({ directories: `vault=${dir}`, checksums: "off" });
    await put(dir, "old.md");
    await off.go();
    assertEquals(off.data.get("snapshot-vault-1")!.includes("sha256"), false);
    await Deno.rename(`${dir}/old.md`, `${dir}/new.md`);
    const r = await off.go();
    assertEquals(counts(r), "vault: 1 added, 1 removed, 0 changed");
    assertEquals(lines(r), ["Added: new.md", "Removed: old.md"]);
    // Checksums turned on: the older snapshot still has none.
    off.context.globalArgs.checksums = "on";
    await Deno.rename(`${dir}/new.md`, `${dir}/newer.md`);
    assertEquals(
      counts(await off.go()),
      "vault: 1 added, 1 removed, 0 changed",
    );
  });
});

Deno.test("AC4: nothing changed gives no items and the agreed text", async () => {
  await withDir(async (dir) => {
    const s = store({ directories: `vault=${dir}` });
    await put(dir, "a.md");
    await s.go();
    const r = await s.go();
    assertEquals(r.items, []);
    assertEquals(r.text, NOTHING);
    assertEquals(
      (r.comparison as { newer: { number: number } }).newer.number,
      2,
    );
  });
});

Deno.test("AC5: left-out names at any depth and left-out paths are never in a snapshot", async () => {
  await withDir(async (dir) => {
    const s = store({
      directories: `vault=${dir}`,
      leaveOut: ".git, Archive/, ./Drafts ,notes/private/,./notes//old",
    });
    for (
      const p of [
        ".git/config",
        "deep/.git/config",
        "Archive/a.md",
        "deep/Drafts/b.md",
        "notes/private/c.md",
        "notes/old/d.md",
        ".gitignore",
        "deep/notes/private/kept.md",
        "Archived.md",
      ]
    ) await put(dir, p);
    await s.go();
    assertEquals(paths(s, "snapshot-vault-1"), [
      ".gitignore",
      "Archived.md",
      "deep/notes/private/kept.md",
    ]);
  });
});

Deno.test("AC5: .obsidian and .git are left out when the setting is not given", async () => {
  await withDir(async (dir) => {
    const s = store({ directories: `vault=${dir}` });
    await put(dir, ".obsidian/app.json");
    await put(dir, "sub/.git/HEAD");
    await put(dir, "a.md");
    await s.go();
    assertEquals(paths(s, "snapshot-vault-1"), ["a.md"]);
  });
});

Deno.test("AC6: an unknown name is answered with the names that are set, and nothing is recorded", async () => {
  await withDir(async (dir) => {
    const s = store({ directories: `site=${dir}/no,vault=${dir}` });
    for (const from of [0, 1]) {
      const r = await s.go("valt", from);
      assertEquals(
        r.items.map((i) => i.text),
        ["There is no directory named valt. The names are: site, vault."],
      );
    }
    assertEquals([...s.data.keys()], ["result"]);
  });
});

Deno.test("104-2: two stored snapshots are compared without taking a new one", async () => {
  await withDir(async (dir) => {
    const s = store({ directories: `vault=${dir}` });
    assertEquals(
      (await s.go("vault", 1)).text,
      "There are no stored snapshots of vault yet.",
    );
    await put(dir, "a.md");
    await s.go();
    await put(dir, "b.md");
    await s.go();
    await Deno.remove(`${dir}/b.md`);
    await s.go();
    await put(dir, "unseen.md");

    const r = await s.go("vault", 1, 2);
    assertMatch(
      r.text,
      /^vault: 1 added, 0 removed, 0 changed, 0 moved from snapshot 1 \([^)]+ UTC\) to snapshot 2 \([^)]+ UTC\)\.\nAdded: b\.md$/,
    );
    assertEquals(lines(await s.go("vault", 2)), ["Removed: b.md"]);
    const same = await s.go("vault", 1, 3);
    assertEquals(
      same.items.map((i) => i.text),
      ["Nothing changed between snapshots 1 and 3 of vault."],
    );
    const refused: [number, number, string][] = [
      [9, 0, "Snapshot 9 of vault is not stored. The stored ones are 1 to 3."],
      [1, 9, "Snapshot 9 of vault is not stored. The stored ones are 1 to 3."],
      [
        -1,
        0,
        "Snapshot -1 of vault is not stored. The stored ones are 1 to 3.",
      ],
      [
        1,
        -2,
        "Snapshot -2 of vault is not stored. The stored ones are 1 to 3.",
      ],
      [
        3,
        2,
        "from has to be an older snapshot of vault than to, but they are 3 and 2. The stored ones are 1 to 3.",
      ],
      [
        3,
        0,
        "from has to be an older snapshot of vault than to, but they are 3 and 3. The stored ones are 1 to 3.",
      ],
    ];
    for (const [from, to, text] of refused) {
      const got = await s.go("vault", from, to);
      assertEquals(got.items.map((i) => i.text), [text]);
      assertEquals(got.comparison, null);
    }
    assertEquals(s.snapshots().length, 3);
    s.data.delete("snapshot-vault-1");
    assertEquals(
      (await s.go("vault", 1, 2)).text,
      "Snapshot 1 of vault is no longer stored.",
    );
  });
});

Deno.test("104-3: what can't be read is named, nothing is recorded, and the next good run compares with the last good one", async () => {
  await withDir(async (dir) => {
    const s = store({ directories: `vault=${dir}` });
    await put(dir, "a.md");
    await put(dir, "locked/b.md");
    await put(dir, "secret.md");
    await s.go();
    await Deno.chmod(`${dir}/locked`, 0o000);
    await Deno.chmod(`${dir}/secret.md`, 0o000);
    try {
      const asRoot = await Deno.readTextFile(`${dir}/secret.md`).then(
        () => true,
        () => false,
      );
      if (asRoot) return; // root reads everything: nothing to see here
      const before = [...s.data.keys()];
      const r = await s.go();
      assertEquals(r.items.map((i) => i.text), [
        "vault can't be read in full:\nlocked (permission denied)\nsecret.md (permission denied)\nNo snapshot was recorded.",
      ]);
      assertEquals([...s.data.keys()], before);
      // Left out, neither stops the run.
      const out = store({
        directories: `vault=${dir}`,
        leaveOut: "locked,secret.md",
      });
      assertMatch((await out.go()).text, /Recorded this one as snapshot 1/);
      // A file's content is not needed without checksums.
      const off = store({
        directories: `vault=${dir}`,
        leaveOut: "locked",
        checksums: "off",
      });
      assertMatch((await off.go()).text, /snapshot 1 \(2 files\)/);
    } finally {
      await Deno.chmod(`${dir}/locked`, 0o755);
      await Deno.chmod(`${dir}/secret.md`, 0o644);
    }
    await put(dir, "c.md");
    const r = await s.go();
    assertMatch(r.text, /since snapshot 1 /);
    assertEquals(lines(r), ["Added: c.md"]);
  });
});

Deno.test("104-3: twenty unreadable paths are named, then how many more", async () => {
  await withDir(async (dir) => {
    for (let i = 10; i < 33; i++) {
      await Deno.mkdir(`${dir}/d${i}`, { mode: 0o000 });
    }
    const asRoot = await Array.fromAsync(Deno.readDir(`${dir}/d10`)).then(
      () => true,
      () => false,
    );
    const r = asRoot ? null : await store({ directories: `vault=${dir}` }).go();
    for (let i = 10; i < 33; i++) await Deno.chmod(`${dir}/d${i}`, 0o755);
    if (r === null) return;
    const l = r.text.split("\n");
    assertEquals(l.length, 23);
    assertEquals(l[20], "d29 (permission denied)");
    assertEquals(l[21], "and 3 more");
  });
});

Deno.test("104-3: a missing root, or one that is a file, is named and nothing is recorded", async () => {
  await withDir(async (dir) => {
    await put(dir, "file");
    const s = store({ directories: `vault=${dir}/gone,file=${dir}/file` });
    assertEquals(
      (await s.go()).text,
      `vault can't be read in full:\n${dir}/gone (not found)\nNo snapshot was recorded.`,
    );
    assertEquals(
      (await s.go("file")).text,
      `file can't be read in full:\n${dir}/file (not a directory)\nNo snapshot was recorded.`,
    );
    assertEquals([...s.data.keys()], ["result"]);
  });
});

Deno.test("changed says what differs: size, time or checksum", async () => {
  await withDir(async (dir) => {
    const s = store({ directories: `vault=${dir}` });
    const then = new Date("2026-01-02T03:04:05Z");
    for (const p of ["size", "sum", "time"]) {
      await put(dir, p, "12345");
      await Deno.utime(`${dir}/${p}`, then, then);
    }
    await s.go();
    await put(dir, "size", "123456");
    await put(dir, "sum", "54321");
    await Deno.utime(`${dir}/size`, then, then);
    await Deno.utime(`${dir}/sum`, then, then);
    await Deno.utime(`${dir}/time`, then, new Date("2026-01-03T00:00:00Z"));
    assertEquals(lines(await s.go()), [
      "Changed: size (size, checksum)",
      "Changed: sum (checksum)",
      "Changed: time (time)",
    ]);
  });
});

Deno.test("F1: a directory emptied between two runs lists every file as removed", async () => {
  await withDir(async (dir) => {
    const s = store({ directories: `vault=${dir}` });
    await put(dir, "a.md");
    await put(dir, "sub/b.md");
    await s.go();
    await Deno.remove(`${dir}/a.md`);
    await Deno.remove(`${dir}/sub`, { recursive: true });
    const r = await s.go();
    assertEquals(lines(r), ["Removed: a.md", "Removed: sub/b.md"]);
    assertEquals(paths(s, "snapshot-vault-2"), []);
  });
});

Deno.test("F4: the result is written before the index, so a run cut off there repeats the comparison", async () => {
  await withDir(async (dir) => {
    const s = store({ directories: `vault=${dir}` });
    await put(dir, "a.md");
    await s.go();
    assertEquals(s.order, [
      "snapshot:snapshot-vault-1",
      "result:result",
      "index:index-vault",
    ]);
    await put(dir, "b.md");
    const index = s.data.get("index-vault")!;
    await s.go();
    s.data.set("index-vault", index); // as if cut off before the index
    const r = await s.go();
    assertEquals(lines(r), ["Added: b.md"]);
    assertEquals(s.snapshots().length, 2);
  });
});

Deno.test("a leave-out list changed between snapshots does not read as files added or removed", async () => {
  await withDir(async (dir) => {
    const s = store({ directories: `vault=${dir}`, leaveOut: "x" });
    await put(dir, "a.md");
    await put(dir, "x/1");
    await put(dir, "y/1");
    await s.go();
    s.context.globalArgs.leaveOut = "y";
    assertEquals((await s.go()).text, NOTHING);
    s.context.globalArgs.leaveOut = "x";
    await put(dir, "b.md");
    assertEquals(lines(await s.go()), ["Added: b.md"]);
  });
});

Deno.test("a name that points at another directory is not compared, and says so", async () => {
  await withDir(async (dir) => {
    await put(dir, "one/a.md");
    await put(dir, "two/b.md");
    const s = store({ directories: `vault=${dir}/one` });
    await s.go();
    // F7: another spelling of the same directory is the same directory.
    s.context.globalArgs.directories = `vault=${dir}/two/../one/`;
    assertEquals((await s.go()).text, NOTHING);
    s.context.globalArgs.directories = `vault=${dir}/two`;
    const r = await s.go();
    assertEquals(
      r.text,
      "vault now points at another directory than in snapshot 2, so there is nothing to compare. Recorded this one as snapshot 3 (1 file).",
    );
    assertEquals(r.comparison, null);
    // F6: the same for two stored ones.
    assertEquals(
      (await s.go("vault", 1, 3)).items.map((i) => i.text),
      [
        "vault pointed at another directory in snapshot 1 than in snapshot 3, so there is nothing to compare.",
      ],
    );
  });
});

Deno.test("the previous snapshot no longer stored is said, and this one recorded", async () => {
  await withDir(async (dir) => {
    const s = store({ directories: `vault=${dir}` });
    await s.go();
    s.data.delete("snapshot-vault-1");
    assertEquals(
      (await s.go()).text,
      "Snapshot 1 of vault is no longer stored, so there is nothing to compare. Recorded this one as snapshot 2 (0 files).",
    );
  });
});

Deno.test("names match without regard to case, and a path may hold a comma or start with ~/", async () => {
  await withDir(async (dir) => {
    await put(dir, "a, b/x.md");
    const home = Deno.env.get("HOME");
    const s = store({ directories: `Vault=${dir}/a, b, home=~/x` });
    try {
      Deno.env.set("HOME", `${dir}/a, b`);
      await Deno.mkdir(`${dir}/a, b/x`);
      await put(dir, "a, b/x/in-home.md");
      await s.go("home");
    } finally {
      if (home === undefined) Deno.env.delete("HOME");
      else Deno.env.set("HOME", home);
    }
    assertEquals(paths(s, "snapshot-home-1"), ["in-home.md"]);
    assertMatch((await s.go("VAULT")).text, /snapshot of Vault to compare/);
    assertEquals((await s.go("vault")).text, NOTHING);
    assertEquals(paths(s, "snapshot-vault-2"), ["x.md", "x/in-home.md"]);
  });
});

Deno.test("a malformed setting stops the run and names the setting", async () => {
  const good = { directories: "vault=/tmp", leaveOut: ".git", checksums: "on" };
  const bad: [keyof GlobalArgs, string][] = [
    ["directories", "vault"],
    ["directories", "vault=notes"],
    ["directories", "vault="],
    ["directories", "my vault=/tmp"],
    ["directories", `${"a".repeat(65)}=/tmp`],
    ["directories", "vault.=/tmp"],
    ["directories", "vault=/tmp,Vault=/var"],
    ["leaveOut", ".git,,x"],
    ["leaveOut", "./"],
    ["leaveOut", "/etc"],
    ["leaveOut", "~/x"],
    ["leaveOut", "a/../b"],
    ["checksums", "yes"],
  ];
  for (const [key, value] of bad) {
    const s = store({ ...good, [key]: value });
    await assertRejects(
      () => s.go(),
      Error,
      `The ${key} setting`,
      `${key}=${value}`,
    );
    assertEquals(s.data.size, 0);
  }
});

Deno.test("links are recorded and never followed", async () => {
  await withDir(async (dir) => {
    await put(dir, "root/a.md");
    await put(dir, "outside/secret.md");
    await Deno.symlink("../outside", `${dir}/root/link`);
    await Deno.symlink(".", `${dir}/root/loop`);
    await Deno.symlink("nowhere", `${dir}/root/dangling`);
    await Deno.symlink("root", `${dir}/vault`);
    const s = store({ directories: `vault=${dir}/vault` });
    await s.go();
    assertEquals(paths(s, "snapshot-vault-1"), [
      "a.md",
      "dangling",
      "link",
      "loop",
    ]);
    await put(dir, "outside/another.md");
    assertEquals((await s.go()).text, NOTHING);
    await Deno.remove(`${dir}/root/dangling`);
    await Deno.symlink("nowhere-else", `${dir}/root/dangling`);
    assertMatch(lines(await s.go())[0], /^Changed: dangling \(size, /);
  });
});

Deno.test("a control character in a file name is escaped, and a vault expression is left as it is", async () => {
  await withDir(async (dir) => {
    const s = store({ directories: `vault=${dir}` });
    await s.go();
    await put(dir, "two\nlines\x1b.md");
    await put(dir, "${{ vault.get('v', 'k') }}");
    assertEquals(lines(await s.go()), [
      "Added: ${{ vault.get('v', 'k') }}",
      "Added: two\\nlines\\x1b.md",
    ]);
    assertEquals((await s.go()).text, NOTHING);
  });
});

Deno.test("a run changes nothing in the directory", async () => {
  await withDir(async (dir) => {
    await put(dir, "a.md");
    await put(dir, "sub/b.md");
    const look = async () => {
      const seen: unknown[] = [];
      for (const p of ["", "/a.md", "/sub", "/sub/b.md"]) {
        const i = await Deno.lstat(dir + p);
        seen.push([p, i.size, i.mtime, i.mode, i.ino]);
      }
      return seen;
    };
    const before = await look();
    const s = store({ directories: `vault=${dir}` });
    await s.go();
    await s.go();
    assertEquals(await look(), before);
  });
});

Deno.test("F9: a context without the data readers is a clear error", async () => {
  await withDir(async (dir) => {
    const { globalArgs, writeResource } =
      store({ directories: `vault=${dir}` }).context;
    await assertRejects(
      () =>
        model.methods.run.execute({ name: "vault", from: 0, to: 0 }, {
          globalArgs,
          writeResource,
        }),
      Error,
      "swamp gave this run no way to read or write stored snapshots",
    );
  });
});

// ---------------------------------------------------------------------------
// The recipe.
// ---------------------------------------------------------------------------

async function recipe() {
  const wf = parseYaml(
    await Deno.readTextFile(
      new URL(
        "../../workflows/workflow-dir-snapshot-recipe.yaml",
        import.meta.url,
      ),
    ),
  ) as { tags: Record<string, string> };
  return JSON.parse(wf.tags.puddlerouterRecipe) as {
    pattern: string;
    dataName: string;
    inputs: Record<string, { capture: number; as: string }>;
    each: { path: string; line: string };
    template: string;
    empty: string;
  };
}

Deno.test("the recipe takes both agreed phrases, with or without closing punctuation", async () => {
  const r = await recipe();
  const pattern = new RegExp(`^(?:${r.pattern})$`, "i");
  for (const said of ["what changed in vault", "snapshot vault"]) {
    for (const end of ["", "?", ".", " ?", "!"]) {
      assertEquals(pattern.exec(said + end)?.[1], "vault", said + end);
    }
  }
  assertEquals(pattern.exec("Snapshot my.site-2")?.[1], "my.site-2");
  for (
    const other of [
      "what changed in the vault",
      "what changed",
      "snapshot",
      "take a snapshot of vault",
      "what changed in vault yesterday",
      "snapshot vault/notes",
    ]
  ) assertEquals(pattern.test(other), false, other);
  assertEquals(r.inputs, { name: { capture: 1, as: "word" } });
  assertEquals(r.dataName, "result");
});

Deno.test("the recipe shows every line of a long answer, and the agreed text when nothing changed", async () => {
  await withDir(async (dir) => {
    const tag = await recipe();
    // As @puddleworks/recipes renders: at most 20 items of each.
    const render = (attrs: Record<string, unknown>) => {
      const fill = (t: string, v: Record<string, unknown>) =>
        t.replace(/\{(\w+)\}/g, (_m, k: string) => String(v[k] ?? ""));
      const list = attrs[tag.each.path] as Record<string, unknown>[];
      if (list.length === 0) return tag.empty;
      const shown = list.slice(0, 20).map((i) => fill(tag.each.line, i));
      if (list.length > 20) shown.push(`… and ${list.length - 20} more`);
      return fill(tag.template, { ...attrs, lines: shown.join("\n") });
    };
    const s = store({ directories: `vault=${dir}` });
    await s.go();
    for (let i = 0; i < 30; i++) await put(dir, `n${i}.md`);
    const answer = render(await s.go()).split("\n");
    assertEquals(answer.length, 31);
    assertEquals(answer.filter((l) => /^Added: n\d+\.md$/.test(l)).length, 30);
    assertEquals(render(await s.go()), NOTHING);
  });
});
