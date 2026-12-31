/**
 * The `view_image` tool. The image is added to the conversation as a user message right
 * after the tool results, so the (multimodal) main model looks at it itself.
 */

import type { Agent } from "./agent.js";
import type { Message } from "./llm.js";
import { ToolError, params, type Tool } from "./tools/index.js";

export const MAX_IMAGE_BYTES = 5_000_000;

export function imageType(data: Buffer): string | null {
  const starts = (sig: number[] | string) => Buffer.from(sig as any).equals(data.subarray(0, Buffer.from(sig as any).length));
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (starts([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (starts("GIF87a") || starts("GIF89a")) return "image/gif";
  if (data.subarray(0, 4).toString("latin1") === "RIFF" && data.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return null;
}

export function imageMessage(path: string, mime: string, data: Buffer): Message {
  return {
    role: "user",
    content: [
      { type: "text", text: `[Image from view_image: ${path}]` },
      { type: "image_url", image_url: { url: `data:${mime};base64,${data.toString("base64")}` } },
    ],
  };
}

export function makeViewImageTool(agent: Agent): Tool {
  return {
    name: "view_image",
    description: "Look at an image file (PNG, JPEG, GIF, WebP): screenshots, plots, diagrams, scanned text. " +
      "Optionally say what to look for in `question`.",
    parameters: params(["path"], {
      path: { type: "string" },
      question: { type: "string", description: "What to look for (optional)" },
    }),
    readOnly: true,
    async run(args, ctx) {
      const path = ctx.resolve(args.path);
      const data = await ctx.readBytes(path);
      if (data.length > MAX_IMAGE_BYTES) {
        throw new ToolError(`${path} is ${data.length.toLocaleString("en-US")} bytes; images over ` +
          `${MAX_IMAGE_BYTES.toLocaleString("en-US")} bytes are not supported. Make a smaller copy first (for example with Pillow or ImageMagick).`);
      }
      const mime = imageType(data);
      if (!mime) throw new ToolError(`${path} is not a PNG, JPEG, GIF or WebP image`);
      agent.queueMessage(imageMessage(path, mime, data));
      return `Loaded ${path} (${mime}, ${data.length.toLocaleString("en-US")} bytes). It is shown in the next message.`;
    },
  };
}
