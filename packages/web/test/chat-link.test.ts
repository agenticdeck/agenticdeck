import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { describe, expect, it } from 'vitest';
import { ChatImage } from '../src/components/ChatImage';
import { ChatLink, ChatLinkContext } from '../src/components/ChatLink';
import {
  chatMarkdownUrlTransform,
  classifyChatLink,
  localImageApiUrl,
  parseLocalFileUrl,
} from '../src/utils/chat-link';

describe('chatMarkdownUrlTransform', () => {
  it('preserves file:// URLs instead of turning them into empty links', () => {
    const fileUrl = 'file:///home/deck/minigames_shots/sample_corner/corner_high_day.png';
    expect(chatMarkdownUrlTransform(fileUrl)).toBe(fileUrl);
    expect(chatMarkdownUrlTransform('file:///C:/Users/me/shot.png')).toBe('file:///C:/Users/me/shot.png');
  });

  it('keeps standard web/mail links and strips unsafe schemes', () => {
    expect(chatMarkdownUrlTransform('https://example.com/a')).toBe('https://example.com/a');
    expect(chatMarkdownUrlTransform('mailto:test@example.com')).toBe('mailto:test@example.com');
    expect(chatMarkdownUrlTransform('javascript:alert(1)')).toBe('');
    expect(chatMarkdownUrlTransform('ms-msdt:/id')).toBe('');
    expect(chatMarkdownUrlTransform('file:///tmp/a\0b.png')).toBe('');
  });
});

describe('parseLocalFileUrl', () => {
  it('parses POSIX and Windows file:// URLs, decoding spaces and preserving line hashes', () => {
    expect(parseLocalFileUrl('file:///home/deck/minigames_shots/corner_high_day.png')).toEqual({
      filePath: '/home/deck/minigames_shots/corner_high_day.png',
      line: undefined,
    });
    expect(parseLocalFileUrl('file:///home/deck/my%20shots/a%20(2).png')).toEqual({
      filePath: '/home/deck/my shots/a (2).png',
      line: undefined,
    });
    expect(parseLocalFileUrl('file:///home/deck/repo/notes.md#L10-L20')).toEqual({
      filePath: '/home/deck/repo/notes.md',
      line: 'L10-L20',
    });
    expect(parseLocalFileUrl('file://localhost/home/deck/shot.webp')).toEqual({
      filePath: '/home/deck/shot.webp',
      line: undefined,
    });
    expect(parseLocalFileUrl('file:///C:/Users/me/My%20Shot.png')).toEqual({
      filePath: 'C:/Users/me/My Shot.png',
      line: undefined,
    });
  });

  it('rejects remote SMB/UNC hosts in file:// URLs', () => {
    expect(parseLocalFileUrl('file://evil-host/share/shot.png')).toBeNull();
    expect(parseLocalFileUrl('file:////evil-host/share/shot.png')).toBeNull();
    expect(parseLocalFileUrl('//evil-host/share/shot.png')).toBeNull();
  });

  it('resolves workspace-relative links against POSIX and Windows workspaces', () => {
    expect(parseLocalFileUrl('tools/compare_reference.gd#L42', '/home/deck/Projects/minigames')).toEqual({
      filePath: '/home/deck/Projects/minigames/tools/compare_reference.gd',
      line: 'L42',
    });
    expect(parseLocalFileUrl('./shots/corner_high_day.png', 'E:\\projects\\LocalCode')).toEqual({
      filePath: 'E:\\projects\\LocalCode\\shots\\corner_high_day.png',
      line: undefined,
    });
    expect(parseLocalFileUrl('../other/a.png', '/home/deck/Projects/minigames')).toEqual({
      filePath: '/home/deck/Projects/other/a.png',
      line: undefined,
    });
    expect(parseLocalFileUrl('corner_high_day.png', null)).toBeNull();
  });
});

describe('classifyChatLink', () => {
  it('routes local raster images to in-app preview and other local files to reveal', () => {
    expect(
      classifyChatLink('file:///home/deck/minigames_shots/sample_corner/corner_high_day.png')
    ).toEqual({
      kind: 'local-image',
      filePath: '/home/deck/minigames_shots/sample_corner/corner_high_day.png',
      line: undefined,
    });

    expect(
      classifyChatLink('file:///home/deck/Projects/minigames/tools/compare_reference.gd#L12')
    ).toEqual({
      kind: 'local-file',
      filePath: '/home/deck/Projects/minigames/tools/compare_reference.gd',
      line: 'L12',
    });

    // SVGs are not raster images, so they reveal in folder rather than loading in-app
    expect(classifyChatLink('file:///home/deck/icon.svg')).toEqual({
      kind: 'local-file',
      filePath: '/home/deck/icon.svg',
      line: undefined,
    });
  });

  it('routes http/https/mailto externally and blocks empty or unsafe links', () => {
    expect(classifyChatLink('https://github.com/agenticdeck/agenticdeck')).toEqual({
      kind: 'external',
      href: 'https://github.com/agenticdeck/agenticdeck',
    });
    expect(classifyChatLink('mailto:user@example.com')).toEqual({
      kind: 'external',
      href: 'mailto:user@example.com',
    });
    for (const bad of [undefined, '', '   ', '#section', 'javascript:alert(1)', 'file://evil/share/a.png', 'smb://host/x']) {
      expect(classifyChatLink(bad), String(bad)).toEqual({ kind: 'blocked' });
    }
  });

  it('builds the encoded daemon image preview URL', () => {
    expect(localImageApiUrl('/home/deck/my shots/a #1.png')).toBe(
      '/api/local-image?path=%2Fhome%2Fdeck%2Fmy%20shots%2Fa%20%231.png'
    );
  });
});

describe('ReactMarkdown rendering with ChatLink', () => {
  const renderMd = (md: string, workspacePath: string | null = '/home/deck/Projects/minigames') =>
    renderToStaticMarkup(
      React.createElement(
        ChatLinkContext.Provider,
        {
          value: {
            workspacePath,
            onPreviewLocalImage: () => undefined,
            onOpenLocalFile: () => undefined,
          },
        },
        React.createElement(ReactMarkdown, {
          remarkPlugins: [remarkGfm],
          urlTransform: chatMarkdownUrlTransform,
          components: {
            img: ({ src, alt }) => React.createElement(ChatImage, { src, alt }),
            a: ({ href, title, children }) => React.createElement(ChatLink, { href, title }, children),
          },
          children: md,
        })
      )
    );

  it('renders file:// png links as non-navigating buttons instead of empty <a href=""> links', () => {
    const html = renderMd(
      '[corner_high_day.png](file:///home/deck/minigames_shots/sample_corner/corner_high_day.png)'
    );
    expect(html).not.toContain('<a ');
    expect(html).not.toContain('href=""');
    expect(html).toContain('<button type="button" class="chat-local-link"');
    expect(html).toContain('Preview image: /home/deck/minigames_shots/sample_corner/corner_high_day.png');
    expect(html).toContain('>corner_high_day.png</button>');
  });

  it('renders non-image file:// and relative links as reveal buttons, web links as external anchors, and unsafe links as spans', () => {
    const html = renderMd(
      [
        '[compare](tools/compare_reference.gd)',
        '[docs](https://example.com/docs)',
        '[bad](javascript:alert(1))',
        '![shot](file:///home/deck/shot.png)',
      ].join(' | ')
    );
    expect(html).toContain('Copy path: /home/deck/Projects/minigames/tools/compare_reference.gd');
    expect(html).toContain('<a href="https://example.com/docs" target="_blank" rel="noreferrer"');
    expect(html).toContain('<span class="chat-blocked-link">bad</span>');
    expect(html).not.toContain('<img ');
    expect(html).toContain('Preview image: /home/deck/shot.png');
  });
});
