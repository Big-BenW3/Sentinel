import type { Env } from "./types";
import type { TelegramClient } from "./telegram";

/** Voice-note transcription via Workers AI Whisper (PRD Journey F). Returns null when unconfigured. */
export async function transcribeVoice(
  env: Env,
  telegram: TelegramClient,
  voiceFileId: string,
): Promise<string | null> {
  if (!env.AI) return null;
  try {
    const file = await telegram.getFile(voiceFileId);
    if (!file.file_path) return null;
    const audio = await telegram.downloadFile(file.file_path);
    const result = await env.AI.run("@cf/openai/whisper", { audio: [...new Uint8Array(audio)] });
    return result.text?.trim() || null;
  } catch {
    return null;
  }
}
