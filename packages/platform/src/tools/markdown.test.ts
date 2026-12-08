import { describe, expect, it } from 'vitest';
import { decodeEntities, htmlToMarkdown } from './markdown.js';

describe('htmlToMarkdown', () => {
  it('converts headings, paragraphs and inline formatting', () => {
    const markdown = htmlToMarkdown(
      '<h1>Title</h1><p>Some <strong>bold</strong> and <em>italic</em> text with <code>code</code>.</p><h2>Next</h2><p>More.</p>',
    );
    expect(markdown).toBe('# Title\n\nSome **bold** and *italic* text with `code`.\n\n## Next\n\nMore.\n');
  });

  it('converts links and images and resolves them against the base URL', () => {
    const markdown = htmlToMarkdown(
      '<p>See <a href="/docs?a=1">the docs</a> and <img src="img/logo.png" alt="Logo"> or <a href="javascript:alert(1)">this</a>.</p>',
      { baseUrl: 'http://example.test/base/page.html' },
    );
    expect(markdown).toBe(
      'See [the docs](http://example.test/docs?a=1) and ![Logo](http://example.test/base/img/logo.png) or this.\n',
    );
  });

  it('converts lists, including nested and ordered ones', () => {
    const markdown = htmlToMarkdown(
      '<ul><li>One</li><li>Two<ol start="3"><li>Three</li><li>Four</li></ol></li></ul><p>After</p>',
    );
    expect(markdown).toBe('- One\n- Two\n  3. Three\n  4. Four\n\nAfter\n');
  });

  it('drops scripts, styles, comments and the document head', () => {
    const markdown = htmlToMarkdown(
      '<!doctype html><html><head><title>T</title><style>p{color:red}</style></head>' +
        '<body><!-- hidden --><script>var a = "<p>no</p>";</script><p>Visible</p><noscript>nope</noscript></body></html>',
    );
    expect(markdown).toBe('Visible\n');
  });

  it('keeps preformatted text and decodes entities', () => {
    const markdown = htmlToMarkdown('<p>a &amp; b &lt; c &#169; &#x1F600; &nbsp;d</p><pre>line 1\n  line 2 &gt;</pre>');
    expect(markdown).toBe('a & b < c © 😀 d\n\n```\nline 1\n  line 2 >\n```\n');
  });

  it('converts quotes, rules and line breaks', () => {
    const markdown = htmlToMarkdown('<blockquote>Quoted<br>text</blockquote><hr><p>End</p>');
    expect(markdown).toBe('> Quoted\n> text\n\n---\n\nEnd\n');
  });

  it('converts simple tables', () => {
    const markdown = htmlToMarkdown(
      '<table><thead><tr><th>Name</th><th>Qty</th></tr></thead><tbody><tr><td>Apple</td><td>2</td></tr><tr><td>Pear | x</td><td>5</td></tr></tbody></table>',
    );
    expect(markdown).toBe('| Name | Qty |\n| --- | --- |\n| Apple | 2 |\n| Pear \\| x | 5 |\n');
  });

  it('escapes characters that would change the meaning', () => {
    expect(htmlToMarkdown('<p>2 * 3 = 6 and [x] and a_b</p>')).toBe('2 \\* 3 = 6 and \\[x\\] and a\\_b\n');
  });

  it('survives malformed markup', () => {
    expect(htmlToMarkdown('<p>Unclosed <b>bold <a href="x">link</p><div>next')).toContain('next');
    expect(htmlToMarkdown('a < b and c > d')).toBe('a < b and c > d\n');
    expect(htmlToMarkdown('')).toBe('\n');
  });
});

describe('decodeEntities', () => {
  it('leaves unknown entities alone', () => {
    expect(decodeEntities('&unknown; &amp; &#0; &#x110000;')).toBe('&unknown; & &#0; &#x110000;');
  });
});
