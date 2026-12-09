const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const ts = require("typescript");
const { Window } = require("happy-dom");

const root = path.resolve(__dirname, "..");

// Foundry services are mocked; HTML parsing uses a DOM implementation, not a running world.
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
    document: new Window().document,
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
    const result = await commands.get(name).callback({}, "waves &lt;hello&gt;", chatData);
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

for (const [label, input] of [
  ["LF", "-123\n/em 7688"],
  ["blank line", "-123\n\n/em 7688"],
  ["CRLF", "-123\r\n/em 7688"],
  ["HTML line break", "<p>-123<br>/em 7688</p>"],
  ["HTML self-closing line break", "<p>-123<br />/em 7688</p>"],
  ["HTML paragraphs", "<p>-123</p><p>/em 7688</p>"],
  ["HTML nonbreaking space", "<p>-123<br>/em&nbsp;7688</p>"]
]) {
  test("nested emote after ordinary text: " + label, async () => {
    const runtime = createRuntime();
    const speaker = { actor: "actor-id", alias: "Alice" };
    assert.equal(runtime.call("chatMessage", {}, input, { speaker }), false);
    await new Promise(setImmediate);

    assert.equal(runtime.messages.length, 2);
    assert.equal(runtime.messages[0].content, "-123");
    assert.equal(runtime.messages[0].speaker, speaker);
    assert.equal(runtime.messages[1].content, '<div class="cc-emm"><em><strong>Alice 7688</strong></em></div>');
    assert.equal(runtime.messages[1].flags["comfort-chat"].emm, true);
    assert.deepEqual(runtime.errors, []);
  });
}

for (const alias of ["/emm", "/em", "/me", "/emote"]) {
  for (const [label, parameters] of [
    ["LF", "123\n-asd"],
    ["blank line", "123\n\n-asd"],
    ["HTML line break", "123<br>-asd"],
    ["HTML paragraph fragment", "123</p><p>-asd"]
  ]) {
    test("ordinary text following " + alias + ": " + label, async () => {
      const runtime = createRuntime();
      const commands = registerCommands(runtime);
      const speaker = { actor: "actor-id", alias: "Alice" };
      const result = await commands.get(alias).callback({}, parameters, { speaker });

      assert.equal(Object.keys(result).length, 0);
      assert.equal(runtime.messages.length, 2);
      assert.equal(runtime.messages[0].content, '<div class="cc-emm"><em><strong>Alice 123</strong></em></div>');
      assert.equal(runtime.messages[0].flags["comfort-chat"].emm, true);
      assert.equal(runtime.messages[1].content, "-asd");
      assert.equal(runtime.messages[1].speaker, speaker);
      assert.equal(runtime.messages[1].flags?.["comfort-chat"]?.emm, undefined);
      assert.deepEqual(runtime.errors, []);
    });
  }
}

for (const input of ["/em\n-asd", "<p>/em<br>-asd</p>", "<p>/em</p><p>-asd</p>"]) {
  test("empty nested emote does not consume the following line: " + input, async () => {
    const runtime = createRuntime();
    assert.equal(runtime.call("chatMessage", {}, input, { speaker: {} }), false);
    await new Promise(setImmediate);

    assert.equal(runtime.notifications.length, 1);
    assert.equal(runtime.messages.length, 0);
    assert.deepEqual(runtime.errors, []);
  });
}

for (const parameters of ["<br>-asd", "</p><p>-asd"]) {
  test("empty command callback does not consume following HTML text: " + parameters, async () => {
    const runtime = createRuntime();
    const commands = registerCommands(runtime);
    const result = await commands.get("/em").callback({}, parameters, { speaker: {} });

    assert.equal(Object.keys(result).length, 0);
    assert.equal(runtime.notifications.length, 1);
    assert.equal(runtime.messages.length, 0);
    assert.deepEqual(runtime.errors, []);
  });
}

test("ordinary multiline blocks retain their grouping around a nested emote", async () => {
  const runtime = createRuntime();
  const input = "<p>one<br>two<br>/em waves<br>three<br>four</p>";
  assert.equal(runtime.call("chatMessage", {}, input, { speaker: { alias: "Alice" } }), false);
  await new Promise(setImmediate);

  assert.equal(runtime.messages.length, 3);
  assert.equal(runtime.messages[0].content, "one<br>two");
  assert.equal(runtime.messages[1].content, '<div class="cc-emm"><em><strong>Alice waves</strong></em></div>');
  assert.equal(runtime.messages[2].content, "three<br>four");
  assert.deepEqual(runtime.errors, []);
});

test("ordinary paragraphs retain separate messages before a nested emote", async () => {
  const runtime = createRuntime();
  assert.equal(runtime.call("chatMessage", {}, "<p>one</p><p>two</p><p>/em waves</p>", { speaker: { alias: "Alice" } }), false);
  await new Promise(setImmediate);

  assert.equal(runtime.messages.length, 3);
  assert.equal(runtime.messages[0].content, "one");
  assert.equal(runtime.messages[1].content, "two");
  assert.equal(runtime.messages[2].flags["comfort-chat"].emm, true);
  assert.deepEqual(runtime.errors, []);
});

test("HTML entities remain literal text when mixed messages are created", async () => {
  const runtime = createRuntime();
  const input = "<p>&lt;img src=x&gt;<br>/em &lt;hello&gt;</p>";
  assert.equal(runtime.call("chatMessage", {}, input, { speaker: { alias: "Alice <mage>" } }), false);
  await new Promise(setImmediate);

  assert.equal(runtime.messages.length, 2);
  assert.equal(runtime.messages[0].content, "&lt;img src=x&gt;");
  assert.equal(runtime.messages[1].content, '<div class="cc-emm"><em><strong>Alice &lt;mage&gt; &lt;hello&gt;</strong></em></div>');
  assert.deepEqual(runtime.errors, []);
});

test("nested desc after an HTML line break keeps its full body and speaker", async () => {
  const runtime = createRuntime();
  const commands = registerCommands(runtime);
  const speaker = { actor: "actor-id", alias: "Alice" };
  const chatLog = { processMessage: async (content, options) => runtime.messages.push({ content, ...options }) };
  await commands.get("/em").callback(chatLog, "waves<br>/desc Night falls<br>Still dark", { speaker });

  assert.equal(runtime.messages.length, 2);
  assert.equal(runtime.messages[0].flags["comfort-chat"].emm, true);
  assert.equal(runtime.messages[1].content, "/desc Night falls\nStill dark");
  assert.equal(runtime.messages[1].speaker, speaker);
  assert.deepEqual(runtime.errors, []);
});

test("consecutive nested emotes retain their shared message", async () => {
  const runtime = createRuntime();
  assert.equal(runtime.call("chatMessage", {}, "<p>/em waves</p><p>/me smiles</p>", { speaker: { alias: "Alice" } }), false);
  await new Promise(setImmediate);

  assert.equal(runtime.messages.length, 1);
  assert.equal(runtime.messages[0].content, '<div class="cc-emm"><em><strong>Alice waves<br><br>smiles</strong></em></div>');
  assert.deepEqual(runtime.errors, []);
});

test("ordinary HTML without commands remains available to core chat handling", () => {
  const runtime = createRuntime();
  assert.equal(runtime.call("chatMessage", {}, "<p>one<br>two</p>", { speaker: {} }), undefined);
  assert.equal(runtime.messages.length, 0);
  assert.equal(runtime.notifications.length, 0);
  assert.deepEqual(runtime.errors, []);
});

const CLIPBOARD_PAYLOAD = 'Торгрим "Черный Молот" <span style="color: rgb(207, 210, 218); font-family: &#x27;Roboto, sans-serif&#x27;">выфвфывфывфыв</span>';

for (const alias of ["/emm", "/em", "/me", "/emote"]) {
  test("copied chat span is plain text through " + alias, async () => {
    const runtime = createRuntime();
    const commands = registerCommands(runtime);
    await commands.get(alias).callback({}, CLIPBOARD_PAYLOAD, { speaker: { alias: "Боб" } });
    assert.equal(runtime.messages.length, 1);
    const rendered = runtime.context.document.createElement("div");
    rendered.innerHTML = runtime.messages[0].content;
    assert.equal(rendered.textContent, 'Боб Торгрим "Черный Молот" выфвфывфывфыв');
    assert.equal(rendered.querySelector("span"), null);
    assert.deepEqual(runtime.errors, []);
  });
}

for (const [parameters, expected] of [
  ["<span><em><strong>улыбается</strong></em></span>", "улыбается"],
  ["держит <b>молот</b>", "держит молот"],
  ["<i>молчит</i>", "молчит"],
  ["улыбается &amp; машет", "улыбается & машет"],
  ["говорит &lt;hello&gt; и &lt;привет&gt;", "говорит <hello> и <привет>"],
  ["&lt;span class=&quot;example&quot;&gt;текст&lt;/span&gt;", '<span class="example">текст</span>']
]) {
  test("clipboard normalization and single decoding: " + parameters, async () => {
    const runtime = createRuntime();
    const commands = registerCommands(runtime);
    await commands.get("/em").callback({}, parameters, { speaker: { alias: "Боб" } });
    assert.equal(runtime.messages.length, 1);
    const rendered = runtime.context.document.createElement("div");
    rendered.innerHTML = runtime.messages[0].content;
    assert.equal(rendered.textContent, "Боб " + expected);
    assert.equal(rendered.querySelector("span"), null);
    assert.deepEqual(runtime.errors, []);
  });
}

test("copied empty formatting triggers the empty-emote warning", async () => {
  const runtime = createRuntime();
  const commands = registerCommands(runtime);
  await commands.get("/em").callback({}, '<span style="color: red"><strong></strong></span>', { speaker: { alias: "Боб" } });
  assert.equal(runtime.messages.length, 0);
  assert.equal(runtime.notifications.length, 1);
  assert.deepEqual(runtime.errors, []);
});
