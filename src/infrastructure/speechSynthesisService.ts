import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';

import { EdgeTTS } from 'node-edge-tts';
import * as vscode from 'vscode';

const maxCacheEntries = 50;

export class SpeechSynthesisService {
	private readonly cache = new Map<string, string>();

	public constructor(private readonly context: vscode.ExtensionContext) {}

	public async synthesize(text: string): Promise<string> {
		const configuration = vscode.workspace.getConfiguration('speckitBoard.speech');
		const voice = configuration.get<string>('voice', 'de-DE-KatjaNeural');
		const rate = configuration.get<string>('rate', 'default');
		const normalizedText = text.replace(/\s+/gu, ' ').trim().slice(0, 1_000);
		const cacheKey = `${voice}\n${rate}\n${normalizedText}`;
		const cached = this.cache.get(cacheKey);
		if (cached !== undefined) {
			return cached;
		}

		await vscode.workspace.fs.createDirectory(this.context.globalStorageUri);
		const audioPath = vscode.Uri.joinPath(this.context.globalStorageUri, `speech-${randomUUID()}.mp3`).fsPath;
		try {
			const tts = new EdgeTTS({
				voice,
				lang: 'de-DE',
				outputFormat: 'audio-24khz-96kbitrate-mono-mp3',
				rate,
				timeout: 20_000,
			});
			await tts.ttsPromise(normalizedText, audioPath);
			const audio = (await readFile(audioPath)).toString('base64');
			this.cache.set(cacheKey, audio);
			if (this.cache.size > maxCacheEntries) {
				this.cache.delete(this.cache.keys().next().value as string);
			}
			return audio;
		} finally {
			await rm(audioPath, { force: true });
		}
	}
}