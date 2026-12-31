import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { KEEP_IMAGES, MAX_IMAGES, isImageMessage, promptChars } from "../src/agent.js";
import { imageType } from "../src/vision.js";
import { textReply, toolReply } from "./fakeApi.js";
import { runTask, useEnv } from "./helpers.js";
import { tinyPng } from "./png.js";

const env = useEnv();


describe("view_image", () => {
  it("detects image types", () => {
    expect(imageType(tinyPng())).toBe("image/png");
    expect(imageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1]))).toBe("image/jpeg");
    expect(imageType(Buffer.from("RIFF\0\0\0\0WEBPVP8 ", "latin1"))).toBe("image/webp");
    expect(imageType(Buffer.from("GIF89a..."))).toBe("image/gif");
    expect(imageType(Buffer.from("hello"))).toBeNull();
  });

  it("shows the image to the model right after the tool results", async () => {
    writeFileSync(join(env.work, "shot.png"), tinyPng());
    env.api.queue(toolReply([["c1", "view_image", { path: "shot.png" }]]), textReply("It is red."));
    const [, r] = await runTask(env);
    expect(r.finalText).toBe("It is red.");
    const msgs = env.api.requests[1].messages;
    expect(msgs.at(-2).role).toBe("tool");
    expect(msgs.at(-2).content).toContain("shown in the next message");
    expect(msgs.at(-1).role).toBe("user");
    expect(msgs.at(-1).content[1].image_url.url.startsWith("data:image/png;base64,")).toBe(true);
    expect(env.api.requests[0].tools.map((t: any) => t.function.name)).toContain("view_image");
  });

  it("rejects files that are not images", async () => {
    writeFileSync(join(env.work, "notes.txt"), "hello");
    env.api.queue(toolReply([["c1", "view_image", { path: "notes.txt" }]]), textReply("ok"));
    await runTask(env);
    expect(env.api.requests[1].messages.at(-1).content).toContain("not a PNG, JPEG, GIF or WebP");
  });

  it("prunes images in batches and estimates their cost cheaply", async () => {
    const big = Buffer.concat([tinyPng(), Buffer.alloc(400_000)]);
    for (let i = 0; i <= MAX_IMAGES; i++) writeFileSync(join(env.work, `s${i}.png`), big);
    env.api.queue(...Array.from({ length: MAX_IMAGES + 1 }, (_, i) => toolReply([[`c${i}`, "view_image", { path: `s${i}.png` }]])), textReply("done"));
    const [, r] = await runTask(env);
    expect(r.status).toBe("done");
    const beforePrune = env.api.requests[MAX_IMAGES].messages;
    expect(beforePrune.filter(isImageMessage).length).toBe(MAX_IMAGES);
    const last = env.api.requests.at(-1)!.messages;
    expect(last.filter(isImageMessage).length).toBe(KEEP_IMAGES);
    expect(JSON.stringify(last)).toContain("image removed from context");
    expect(promptChars(beforePrune)).toBeLessThan(200_000);
  });
});
