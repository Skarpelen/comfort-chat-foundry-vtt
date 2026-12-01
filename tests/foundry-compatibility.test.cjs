const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const ts = require("typescript");

const root = path.resolve(__dirname, "..");

// Foundry services and the message element are mocked; this is not an engine or browser test.
function createRuntime() {
  const hooks = new Map();
  const messages = [];
  const errors = [];
  const notifications = [];
  const flags = new Map();
  const actor = {
    effects: [],
    getFlag: (_module, key) => flags.get(key),
    setFlag: async (_module, key, value) => flags.set(key, value),
    unsetFlag: async (_module, key) => flags.delete(key),
    createEmbeddedDocuments: async (_type, data) => {
      actor.effects.push(...data.map(effect => ({
        ...effect,
        getFlag: (module, key) => effect.flags[module]?.[key]
      })));
    }
  };
  const context = vm.createContext({
    console: { log() {}, warn() {}, error: (...args) => errors.push(args) },
    CONFIG: { statusEffects: {} },
    CONST: { CHAT_MESSAGE_STYLES: { IC: 2, OOC: 1 } },
    Hooks: {
      on(name, callback) {
        const listeners = hooks.get(name) ?? [];
        listeners.push(callback);
        hooks.set(name, listeners);
      },
      once(name, callback) {
        this.on(name, callback);
      }
    },
    game: {
      modules: new Map([["comfort-chat", {}]]),
      settings: { register() {}, get: () => false },
      i18n: { localize: key => key, format: key => key },
      user: { name: "Player" }
    },
    ui: { notifications: {
      warn: message => notifications.push(message),
      info: message => notifications.push(message)
    } },
    ChatMessage: {
      create: async data => messages.push(data),
      getSpeakerActor: () => actor
    },
    foundry: { utils: { randomID: () => "test-id" } },
    Node: { ELEMENT_NODE: 1 },
    HTMLElement: class {
      classList = {
        values: new Set(),
        add(...tokens) { tokens.forEach(token => this.values.add(token)); },
        contains(token) { return this.values.has(token); }
      };
      querySelector() { return null; }
    }
  });
  const modules = new Map();

  function load(filename) {
    const raw = filename.endsWith("?raw");
    filename = filename.replace(/\?raw$/, "");
    if (raw) return fs.readFileSync(filename, "utf8");
    if (filename.endsWith(".json")) return JSON.parse(fs.readFileSync(filename, "utf8"));
    if (filename.endsWith(".scss")) return {};
    if (!path.extname(filename)) {
      filename = fs.existsSync(`${filename}.ts`) ? `${filename}.ts` : path.join(filename, "index.ts");
    }
    if (modules.has(filename)) return modules.get(filename).exports;

    const module = { exports: {} };
    modules.set(filename, module);
    const { outputText } = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }
    });
    const execute = vm.runInContext(`(function(require, exports) { ${outputText}\n})`, context, { filename });
    execute(name => load(name === "fvtt-hook-attacher"
      ? path.join(root, "libs/fvtt-hook-attacher/index.ts")
      : path.resolve(path.dirname(filename), name)), module.exports);
    return module.exports;
  }

  function call(name, ...args) {
    for (const callback of hooks.get(name) ?? []) {
      if (callback(...args) === false) return false;
    }
    return undefined;
  }

  load(path.join(root, "src/ts/module.ts"));
  call("init");
  return { context, messages, errors, notifications, flags, actor, load, call };
}

test("module initializes with the Foundry 14 status-effect dictionary", () => {
  const runtime = createRuntime();
  assert.deepEqual(runtime.errors, []);
  runtime.call("i18nInit");
  assert.ok(runtime.context.CONFIG.statusEffects["comfort-chat-drunk"]);
});

test("drunk status survives the dnd5e i18nInit rebuild and registration is idempotent", () => {
  const runtime = createRuntime();
  const prone = { id: "prone", name: "Prone" };
  runtime.context.CONFIG.statusEffects = { prone };
  runtime.call("i18nInit");
  const status = runtime.context.CONFIG.statusEffects["comfort-chat-drunk"];
  assert.equal(status?.name, "COMFORT-CHAT.effects.drunk.name");
  assert.equal(status.img, "icons/svg/daze.svg");
  assert.equal(runtime.context.CONFIG.statusEffects.prone, prone);

  runtime.load(path.join(root, "src/ts/features/speech/statusEffects.ts")).registerComfortChatStatusEffects();
  assert.equal(runtime.context.CONFIG.statusEffects["comfort-chat-drunk"], status);
});

test("emote styling uses the HTML render hook", () => {
  const runtime = createRuntime();
  const element = new runtime.context.HTMLElement();
  runtime.call("renderChatMessageHTML", { getFlag: () => true }, element);
  assert.ok(element.classList.contains("cc-emm-message"));
  assert.ok(element.classList.contains("cc-emm-no-author"));
});

function registerCommands(runtime) {
  const commands = new Map();
  runtime.call("chatCommandsReady", {
    register(command) {
      assert.equal(command.module, "comfort-chat");
      commands.set(command.name, command);
      for (const alias of command.aliases ?? []) commands.set(alias, command);
    }
  });
  return commands;
}

test("Chat Commander 2 commands preserve emote aliases and create a single escaped message", async () => {
  const runtime = createRuntime();
  const commands = registerCommands(runtime);
  const chatData = { speaker: { alias: "Alice <mage>", actor: "actor-id" } };
  for (const name of ["/emm", "/em", "/me", "/emote"]) {
    const result = await commands.get(name).callback({}, "waves <hello>", chatData);
    assert.equal(Object.keys(result).length, 0);
  }
  assert.equal(runtime.messages.length, 4);
  for (const message of runtime.messages) {
    assert.match(message.content, /Alice &lt;mage&gt; waves &lt;hello&gt;/);
    assert.equal(message.flags["comfort-chat"].emm, true);
    assert.equal(message.speaker.actor, undefined);
  }
  assert.equal(chatData.speaker.actor, "actor-id");
});

test("speech commands update actor flags and effects without creating chat messages", async () => {
  const runtime = createRuntime();
  const commands = registerCommands(runtime);
  for (const [command, parameters] of [["/ccaccent", "dwarf"], ["/ccdrunk", "3"]]) {
    const result = await commands.get(command).callback({}, parameters, { speaker: {} });
    assert.equal(Object.keys(result).length, 0);
  }
  assert.equal(runtime.flags.get("accent"), "dwarf");
  assert.equal(runtime.actor.effects[0].flags["comfort-chat"].drunkLevel, 3);
  assert.equal(runtime.messages.length, 0);
});

test("mixed emote, plain and desc blocks keep their order and the original speaker", async () => {
  const runtime = createRuntime();
  const commands = registerCommands(runtime);
  const chatData = { speaker: { actor: "actor-id", alias: "Alice" } };
  const chatLog = { processMessage: async (content, options) => runtime.messages.push({ content, ...options }) };
  await commands.get("/emm").callback(chatLog, "waves\n\nHello\n\n/desc Night falls", chatData);
  assert.equal(runtime.messages.length, 3);
  assert.match(runtime.messages[0].content, /Alice waves/);
  assert.equal(runtime.messages[1].content, "Hello");
  assert.equal(runtime.messages[2].content, "/desc Night falls");
  assert.equal(runtime.messages[2].speaker, chatData.speaker);
});

test("empty or invalid commands warn without posting a message or falling back to core", async () => {
  const runtime = createRuntime();
  const commands = registerCommands(runtime);
  for (const [command, parameters] of [["/emm", ""], ["/ccaccent", "unknown"], ["/ccdrunk", "6"]]) {
    const result = await commands.get(command).callback({}, parameters, { speaker: {} });
    assert.equal(Object.keys(result).length, 0);
  }
  assert.equal(runtime.notifications.length, 3);
  assert.equal(runtime.messages.length, 0);
  assert.equal(runtime.flags.size, 0);
  assert.equal(runtime.actor.effects.length, 0);
});

test("speech sheet lookup accepts elements from a detached window", () => {
  const runtime = createRuntime();
  Object.assign(runtime.actor, { documentName: "Actor", type: "character", isOwner: true });
  const selectors = [];
  const element = new (class DetachedHTMLElement {
    nodeType = 1;
    querySelector(selector) {
      selectors.push(selector);
      return null;
    }
  })();
  runtime.call("renderApplicationV2", { document: runtime.actor, element });
  assert.deepEqual(selectors, ['section[data-tab="details"]']);
});
