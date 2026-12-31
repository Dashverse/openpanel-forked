// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { replayPlayerOptions } from './replay-utils';

// A minimal recording: meta + full snapshot of an empty page.
const events = [
  {
    type: 4,
    data: { href: 'https://example.com', width: 800, height: 600 },
    timestamp: 1,
  },
  {
    type: 2,
    data: {
      node: {
        type: 0,
        id: 1,
        childNodes: [
          {
            type: 2,
            id: 2,
            tagName: 'html',
            attributes: {},
            childNodes: [
              {
                type: 2,
                id: 3,
                tagName: 'head',
                attributes: {},
                childNodes: [],
              },
              {
                type: 2,
                id: 4,
                tagName: 'body',
                attributes: {},
                childNodes: [],
              },
            ],
          },
        ],
      },
      initialOffset: { top: 0, left: 0 },
    },
    timestamp: 2,
  },
];

describe('replay player options', () => {
  it('does not opt into replaying canvas', () => {
    expect(replayPlayerOptions).not.toHaveProperty('UNSAFE_replayCanvas');
  });

  it('keeps scripts disabled in the replay iframe', async () => {
    const { default: Player } = await import('rrweb-player');
    const target = document.createElement('div');
    document.body.appendChild(target);
    new Player({
      target,
      props: { ...replayPlayerOptions, events, width: 800, height: 600 },
    });
    const iframe = target.querySelector('iframe');
    expect(iframe).not.toBeNull();
    const sandbox = iframe!.getAttribute('sandbox') ?? '';
    expect(sandbox).toContain('allow-same-origin');
    expect(sandbox).not.toContain('allow-scripts');
  });
});
