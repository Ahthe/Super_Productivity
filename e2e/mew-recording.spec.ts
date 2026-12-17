import { expect, test } from "@playwright/test";

test("Mew records synthetic audio, encodes mono WAV, releases input and discards cancelled clips", async ({ page }) => {
  await page.goto("/");
  await page.locator(".cm-content").first().waitFor();
  const outcome = await page.evaluate(async () => {
    const file = "/src/features/companion/flash-dictation.ts";
    const { recordClip, wavBase64 } = await import(file);
    const ctx = new AudioContext();
    await ctx.resume();
    const tone = ctx.createOscillator();
    tone.start();
    const tracks: MediaStreamTrack[] = [];
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
      value: async () => {
        const output = ctx.createMediaStreamDestination();
        tone.connect(output);
        tracks.push(...output.stream.getTracks());
        return output.stream;
      },
    });
    let sends = 0;
    const send = async (blob: Blob) => {
      sends++;
      const wav = atob(await wavBase64(blob));
      return wav.slice(0, 4) + wav.slice(8, 12);
    };
    const header = await new Promise<string>((resolve, reject) => {
      const clip = recordClip(
        {
          started: () => setTimeout(() => clip.stop(), 650),
          thinking: () => {},
          done: resolve,
          error: reject,
        },
        send,
      );
    });
    await new Promise<void>((resolve, reject) => {
      const clip = recordClip(
        {
          started: () => {
            clip.abort();
            setTimeout(resolve, 200);
          },
          thinking: () => {},
          done: reject,
          error: reject,
        },
        send,
      );
    });
    await ctx.close();
    return { header, sends, states: tracks.map((track) => track.readyState) };
  });
  expect(outcome).toEqual({ header: "RIFFWAVE", sends: 1, states: ["ended", "ended"] });
});
