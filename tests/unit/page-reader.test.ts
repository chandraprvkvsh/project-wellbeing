import { expect, it } from 'vitest';
import { extractPage, readPublicPage } from '@/server/research/page-reader';
it('extracts readable page text without scripts, forms or navigation', () => {
  const p = extractPage('<html><title>Evidence</title><body><nav>noise</nav><main><h1>Finding</h1><p>Measured result.</p><script>steal()</script><form>private input</form></main></body></html>', 'text/html');
  expect(p.title).toBe('Evidence'); expect(p.text).toContain('Measured result.'); expect(p.text).not.toMatch(/steal|noise|private input/);
  expect(() => extractPage('x', 'application/pdf')).toThrow();
});
it('refuses private, metadata and credential-bearing destinations before retrieval', async () => {
  for (const url of ['https://127.0.0.1/', 'https://169.254.169.254/', 'https://[::1]/', 'https://[::ffff:127.0.0.1]/', 'https://user:pass@example.com/', 'file:///etc/passwd']) await expect(readPublicPage(url)).rejects.toThrow();
});

it('handles adversarial robots wildcards without regex backtracking and preserves anchor semantics', async () => {
  const { robotsAllows } = await import('@/server/rag/download');
  const started = performance.now();
  expect(robotsAllows({ allow: [], disallow: ['/' + '*a'.repeat(20) + 'b'] }, '/' + 'a'.repeat(100))).toBe(true);
  expect(performance.now() - started).toBeLessThan(1000);
  expect(robotsAllows({ allow: [], disallow: ['/private*end$'] }, '/private-middle-end')).toBe(false);
  expect(robotsAllows({ allow: [], disallow: ['/private*end$'] }, '/private-end/more')).toBe(true);
  expect(robotsAllows({ allow: ['/private/ok'], disallow: ['/private'] }, '/private/ok/file')).toBe(true);
});

it('reads the referenced section of a long page instead of losing it after a prefix cap', () => {
  const p = extractPage('<body><main><section>' + 'Introduction '.repeat(2000) + '</section><section id="target"><h2>TaskGroup</h2><p>Sibling cancellation.</p></section></main></body>', 'text/html', '#target');
  expect(p.text).toContain('Sibling cancellation'); expect(p.text).not.toContain('Introduction');
});
