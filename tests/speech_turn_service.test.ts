import { SpeechTurnService } from '../transport/surfaces/speechTurnService.js';

function runSpeechTurn(text: string, turnEvents: any[] = []) {
  const events: any[] = [];
  const service = new SpeechTurnService(async (input) => {
    for (const event of turnEvents) {
      await input.emit!(event);
    }
    return { text, turnId: 't1', aborted: false, failed: false };
  });

  return service.handle({
    audio: {},
    audioAdapter: {
      transcribe: async () => ({ text: 'open the cars', language: 'en' }),
      synthesize: async ({ text: speechText }: { text: string }) => {
        if (!speechText) {
          throw new Error('TTS input text is empty');
        }
        return { audioStream: new Blob([speechText]).stream() };
      },
    },
    emit: async (event: any) => {
      events.push(event);
    },
  } as any).then(() => events);
}

describe('SpeechTurnService', () => {
  it('forwards a page opened by the agent to the voice client', async () => {
    const openPage = { type: 'open-page', targetPath: '/resource/cars' };
    const events = await runSpeechTurn('Opened.', [openPage, { type: 'text-delta', delta: 'Opened.' }]);

    expect(events).toContainEqual(openPage);
    expect(events.map(({ type }) => type)).not.toContain('text-delta');
  });

  it('ends without an error when the answer has nothing to read aloud', async () => {
    const events = await runSpeechTurn('| id | brand |\n|---|---|\n| 1 | Toyota |');

    expect(events.map(({ type }) => type)).toEqual(['transcript', 'speech-response', 'finish']);
  });
});
