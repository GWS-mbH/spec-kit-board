import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	chatHandler: undefined as ((request: unknown, context: unknown, response: unknown, token: unknown) => Promise<unknown>) | undefined,
	executeCommand: vi.fn(),
	invokeTool: vi.fn(),
	selectChatModels: vi.fn(),
}));

vi.mock('vscode', () => {
	class LanguageModelTextPart {
		public constructor(public readonly value: string) {}
	}

	return {
		CancellationError: class CancellationError extends Error {},
		CancellationTokenSource: class CancellationTokenSource {
			public readonly token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) };
			public cancel(): void {}
			public dispose(): void {}
		},
		LanguageModelTextPart,
		chat: {
			createChatParticipant: vi.fn((_id, handler) => {
				mocks.chatHandler = handler;
				return { dispose: vi.fn() };
			}),
		},
		commands: { executeCommand: mocks.executeCommand },
		lm: {
			tools: [{ name: 'runSubagent' }],
			invokeTool: mocks.invokeTool,
			selectChatModels: mocks.selectChatModels,
		},
	};
});

import { WorkflowRunner } from './workflowRunner';

describe('WorkflowRunner', () => {
	beforeEach(async () => {
		vi.clearAllMocks();
		mocks.selectChatModels.mockResolvedValue([{ name: 'GPT-5', vendor: 'copilot' }]);
		const vscode = await import('vscode');
		mocks.invokeTool.mockResolvedValue({ content: [new vscode.LanguageModelTextPart('Specify completed.')] });
		mocks.executeCommand.mockImplementation(async (_command, options?: { readonly query: string }) => {
			if (options === undefined || !options.query.startsWith(`@speckitBoard /run `)) {
				return;
			}
			const runId = options.query.split(' ').at(-1) ?? '';
			await mocks.chatHandler?.({ command: 'run', prompt: runId, toolInvocationToken: 'chat-token' }, {}, {
				markdown: vi.fn(),
				progress: vi.fn(),
			}, { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) });
		});
	});

	it('loads the mandatory speckit-specify workspace skill', async () => {
		const runner = new WorkflowRunner();
		const result = await runner.run({
			step: 'specify',
			modelId: 'gpt-5',
			effort: 'high',
			instruction: 'Create the specification.',
			workItem: { id: 170251, title: 'Zertifikat Verkauf Debitor', state: 'New' },
		}, cancellationToken());

		expect(mocks.invokeTool).toHaveBeenCalledOnce();
		expect(mocks.invokeTool).toHaveBeenCalledWith('runSubagent', expect.objectContaining({
			toolInvocationToken: 'chat-token',
			input: expect.objectContaining({
				model: 'GPT-5 (copilot)',
				reasoningEffort: 'high',
				prompt: expect.stringMatching(/workspace agent skill `speckit-specify`[\s\S]*every registered pre-execution and post-execution hook[\s\S]*ID: 170251/u),
			}),
		}), expect.anything());
		expect(mocks.invokeTool.mock.calls[0][1].input).not.toHaveProperty('agentName');
		expect(result).toEqual({ text: 'Specify completed.' });
	});

	it('starts every workflow run in a new auto-approved agent chat', async () => {
		const runner = new WorkflowRunner();
		await runner.run({
			step: 'specify',
			modelId: 'gpt-5',
			effort: 'default',
			instruction: 'Restart the specification.',
			workItem: { id: 170251, title: 'Zertifikat Verkauf Debitor', state: 'New' },
		}, cancellationToken());

		expect(mocks.executeCommand.mock.calls.map(call => call[0])).toEqual([
			'workbench.action.chat.newChat',
			'workbench.action.chat.open',
			'workbench.action.chat.open',
		]);
		expect(mocks.executeCommand.mock.calls[1][1]).toEqual({
			mode: 'agent',
			query: '/autoApprove',
			isPartialQuery: false,
		});
		expect(mocks.executeCommand.mock.calls[2][1]).toEqual(expect.objectContaining({
			mode: 'agent',
			query: expect.stringMatching(/^@speckitBoard \/run /u),
		}));
	});

	it('loads the optional speckit-clarify workspace skill', async () => {
		const runner = new WorkflowRunner();
		await runner.run({
			step: 'clarify',
			modelId: 'gpt-5',
			effort: 'default',
			instruction: 'Clarify the specification.',
			workItem: { id: 170251, title: 'Zertifikat Verkauf Debitor', state: 'New' },
		}, cancellationToken());

		expect(mocks.invokeTool).toHaveBeenCalledWith('runSubagent', expect.objectContaining({
			input: expect.objectContaining({ prompt: expect.stringContaining('workspace agent skill `speckit-clarify`') }),
		}), expect.anything());
	});

	it('does not enforce the routed backend model when Auto is selected', async () => {
		mocks.selectChatModels.mockResolvedValue([{ name: 'Claude Fable 5', vendor: 'copilot' }]);
		const runner = new WorkflowRunner();
		await runner.run({
			step: 'specify',
			modelId: 'copilot/auto',
			effort: 'default',
			instruction: 'Create the specification.',
			workItem: { id: 170251, title: 'Zertifikat Verkauf Debitor', state: 'New' },
		}, cancellationToken());

		const invocation = mocks.invokeTool.mock.calls[0][1];
		expect(invocation.input).not.toHaveProperty('model');
		expect(invocation.input).not.toHaveProperty('reasoningEffort');
	});
});

function cancellationToken(): never {
	return { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) } as never;
}