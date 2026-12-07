import { debug, error } from "../../log";
import { MODULE_ID } from "../../constants";
import type { HookDefinitions } from "fvtt-hook-attacher";
import { shouldTransformChatMessage, transformSpeech } from "../speech";

const EMM_COMMANDS: string[] = ["/emm", "/em", "/me", "/emote"];
const DESC_COMMAND = "/desc";
const LINE_SEPARATOR = /\r?\n/;
const DESC_BLOCK_SEPARATOR = /(?:\r?\n[ \t]*)+(?=\/desc(?:[ \t]+|\r?\n|$))/i;

type ParsedChatBlock =
  | { kind: "plain"; text: string }
  | { kind: "emm"; text: string }
  | { kind: "desc"; text: string };

export function onInitHandle(_module: foundry.packages.Module): void {
  debug("EMM feature initializing");

  (Hooks as any).on("chatCommandsReady", (chatCommands: any) => {
    const i18n = (game as any)?.i18n;
    const descTmpl = i18n?.localize?.("COMFORT-CHAT.commands.emm.description") ?? "Post an emote";

    chatCommands.register({
      name: EMM_COMMANDS[0],
      module: MODULE_ID,
      aliases: EMM_COMMANDS.slice(1),
      description: descTmpl,
      icon: '<i class="fas fa-bullhorn"></i>',
      callback: async (chatLog: ChatLog, messageText: string, chatData: any) => {
        const parsed = parseComfortChatInput(`${EMM_COMMANDS[0]} ${messageText ?? ""}`);

        if (parsed.emptyCommand) {
          ui.notifications?.warn(`Please provide a message after ${parsed.emptyCommand}`);
          return {};
        }

        await createComfortChatMessages(chatLog, parsed.blocks, chatData).catch((e) => {
          error("Failed to create comfort chat messages", e);
        });

        return {};
      }
    });
  });
}

export const HOOKS_DEFINITIONS: HookDefinitions = {
  on: [
    {
      name: "chatMessage" as Hooks.HookName,
      callback: (chatLog: ChatLog, messageText: string, chatData: any): boolean | void => {
        const parsed = parseComfortChatInput(messageText);

        if (!parsed.shouldHandle) {
          if (shouldTransformChatMessage(messageText, chatData)) {
            void ChatMessage.create({
              ...chatData,
              content: transformSpeech(messageText, chatData),
              speaker: chatData?.speaker
            }).catch((e: unknown) => {
              error("Failed to create transformed chat message", e);
            });

            return false;
          }

          return;
        }

        if (parsed.emptyCommand) {
          const i18n = (game as any)?.i18n;
          const msg =
            i18n?.format?.("COMFORT-CHAT.notifications.needText", { command: parsed.emptyCommand }) ??
            `Please provide a message after ${parsed.emptyCommand}`;
          ui.notifications?.warn(msg);
          return false;
        }

        void createComfortChatMessages(chatLog, parsed.blocks, chatData).catch((e) => {
          error("Failed to create comfort chat messages", e);
        });

        return false;
      }
    },
    {
      name: "renderChatMessageHTML",
      callback: (message: any, root: HTMLElement): void => {
        try {
          const isEmm =
            message?.getFlag?.(MODULE_ID, "emm") === true ||
            root.querySelector(".cc-emm") != null;

          if (isEmm) {
            root.classList.add("cc-emm-message", "cc-emm-no-author");
            return;
          }

          const previous = root.previousElementSibling as HTMLElement | null;

          if (previous?.classList.contains("cc-emm-message")) {
            root.classList.add("cc-message-after-emm");

            root.classList.remove(
              "same-sender",
              "message-same-sender",
              "continued",
              "compact",
              "no-header"
            );

            forceAuthorBlockVisible(root);
          }
        } catch (e) {
          error("renderChatMessageHTML styling failed", e);
        }
      }
    }
  ]
};

function escapeHtml(input: string): string {
  return input
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function normalizeChatInput(messageText: string): string {
  if (!/<\/?p\b|<br\b/i.test(messageText)) {
    return messageText;
  }

  const template = document.createElement("template");
  // Chat Commander removes the outer paragraph before invoking command callbacks.
  template.innerHTML = `<p>${messageText}</p>`;

  template.content.querySelectorAll("br").forEach((lineBreak) => {
    lineBreak.replaceWith("\n");
  });

  template.content.querySelectorAll("p").forEach((paragraph) => {
    paragraph.append("\n\n");
  });

  return template.content.textContent ?? "";
}

function parseComfortChatInput(messageText: string): {
  shouldHandle: boolean;
  blocks: ParsedChatBlock[];
  emptyCommand?: string;
} {
  const source = normalizeChatInput(messageText ?? "");

  if (startsWithDescCommand(source)) {
    return { shouldHandle: false, blocks: [] };
  }

  const descBlock = extractDescBlock(source);
  const sourceBeforeDesc = descBlock?.sourceBeforeDesc ?? source;
  const rawLines = sourceBeforeDesc.split(LINE_SEPARATOR);
  const hasEmmBlock = rawLines.some((line) => findEmmCommand(line) != null);

  if (!hasEmmBlock && !descBlock) {
    return { shouldHandle: false, blocks: [] };
  }

  const blocks: ParsedChatBlock[] = [];

  for (const [lineIndex, line] of rawLines.entries()) {
    const rawBlock = line.trim();

    if (!rawBlock) {
      continue;
    }

    const command = findEmmCommand(rawBlock);
    const previous = blocks.at(-1);

    if (!command) {
      if (previous?.kind === "plain" && rawLines[lineIndex - 1]?.trim()) {
        previous.text = `${previous.text}\n${rawBlock}`;
      } else {
        blocks.push({ kind: "plain", text: rawBlock });
      }

      continue;
    }

    const text = rawBlock.slice(command.length).trim();

    if (!text) {
      return { shouldHandle: true, blocks: [], emptyCommand: command };
    }

    if (previous?.kind === "emm") {
      previous.text = `${previous.text}\n\n${text}`;
    } else {
      blocks.push({ kind: "emm", text });
    }
  }

  if (descBlock) {
    blocks.push({ kind: "desc", text: descBlock.text });
  }

  return { shouldHandle: true, blocks };
}

function startsWithDescCommand(text: string): boolean {
  const trimmed = text.trimStart().toLowerCase();

  return trimmed === DESC_COMMAND || /^\/desc(?:[ \t]+|\r?\n)/.test(trimmed);
}

function extractDescBlock(source: string):
  | { sourceBeforeDesc: string; text: string }
  | undefined {
  const separator = DESC_BLOCK_SEPARATOR.exec(source);

  if (!separator) {
    return undefined;
  }

  const descStart = separator.index + separator[0].length;

  return {
    sourceBeforeDesc: source.slice(0, separator.index),
    text: source.slice(descStart).trim()
  };
}

function findEmmCommand(text: string): string | undefined {
  const trimmed = text.trimStart().toLowerCase();

  return EMM_COMMANDS.find((command) =>
    trimmed.startsWith(command) && (trimmed === command || /\s/.test(trimmed.charAt(command.length)))
  );
}

async function createComfortChatMessages(
  chatLog: ChatLog,
  blocks: ParsedChatBlock[],
  chatData: any
): Promise<void> {
  for (const block of blocks) {
    if (block.kind === "desc") {
      await (chatLog as any).processMessage(block.text, { speaker: chatData?.speaker });
      continue;
    }

    if (block.kind === "plain") {
      await ChatMessage.create({
        ...chatData,
        content: escapeHtml(transformSpeech(block.text, chatData)).replace(/\r?\n/g, "<br>"),
        speaker: chatData?.speaker
      });
      continue;
    }

    await ChatMessage.create({
      ...chatData,
      content: formatEmm(block.text, chatData),
      speaker: createTechnicalEmmSpeaker(chatData),
      flags: createEmmFlags(chatData)
    });
  }
}

function createTechnicalEmmSpeaker(chatData: any): any {
  const speaker = { ...(chatData?.speaker ?? {}) };
  const randomId = (foundry as any)?.utils?.randomID?.() ?? String(Date.now());

  speaker.alias = `cc-emm-${randomId}`;
  delete speaker.actor;
  delete speaker.token;

  return speaker;
}

function createEmmFlags(chatData: any): Record<string, unknown> {
  return {
    ...(chatData?.flags ?? {}),
    [MODULE_ID]: {
      ...(chatData?.flags?.[MODULE_ID] ?? {}),
      emm: true
    }
  };
}

function formatEmm(messageText: string, chatData: any): string {
  const g: any = game;
  const i18n = g?.i18n;
  const fallback =
    i18n?.localize?.("COMFORT-CHAT.fallback.someone") ??
    "Someone";

  const name = chatData?.speaker?.alias ?? g?.user?.name ?? fallback;
  const safeName = escapeHtml(String(name));
  const safeText = escapeHtml(String(messageText)).replace(/\r?\n/g, "<br>");

  return `<div class="cc-emm"><em><strong>${safeName} ${safeText}</strong></em></div>`;
}

function forceAuthorBlockVisible(root: HTMLElement): void {
  const selectors = [
    ":scope > header",
    ".message-header",
    ".message-sender",
    ".message-portrait",
    ".message-metadata"
  ];

  for (const selector of selectors) {
    root.querySelectorAll<HTMLElement>(selector).forEach((element) => {
      element.style.removeProperty("display");
      element.style.removeProperty("visibility");
    });
  }
}
