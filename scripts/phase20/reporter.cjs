// Do not copy server output, request URLs, response bodies or stacks into reports.
const path = require('node:path');
const fs = require('node:fs');
const relative = name => path.relative(process.cwd(), name).replaceAll('\\', '/');
function metrics(row) {
  return { lines: row.coveredLinePercent, branches: row.coveredBranchPercent,
    functions: row.coveredFunctionPercent };
}

module.exports = async function* report(events) {
  const results = [], diagnostics = [];
  let coverage, counts;
  for await (const { type, data } of events) {
    if (type === 'test:diagnostic' && data.message.startsWith('{"id":')) {
      diagnostics.push(JSON.parse(data.message));
    }
    if (type === 'test:summary' && !data.file) counts = data.counts;
    if (type === 'test:coverage') {
      const { files, totals } = data.summary;
      coverage = { total: metrics(totals), files: Object.fromEntries(
        files.map(file => [relative(file.path), metrics(file)])) };
    }
    if (!['test:pass', 'test:fail'].includes(type) || data.details.type === 'suite') continue;
    const err = data.details.error?.cause ?? data.details.error;
    const status = data.skip ? 'skipped' : data.todo ? 'todo' : err ? 'failed' : 'passed';
    const row = { name: data.name, status };
    if (err) {
      row.error = err.code || err.name || 'test failure';
      row.message = String(err.message).split('\n')[0].slice(0, 160)
        .replace(/[a-f0-9]{24,}/gi, '[id]').replace(/mongodb\S+/gi, '[uri]');
      if (err.operator && /^(H|F)\d+ /.test(row.name)) {
        const describe = value => (JSON.stringify(value) ?? 'undefined')
          .replace(/[a-f0-9]{24,}/gi, '[id]').slice(0, 200);
        row.actual = describe(err.actual);
        row.expected = describe(err.expected);
      }
    }
    results.push(row);
  }
  fs.writeFileSync(process.env.AUDIT_RESULT, JSON.stringify({ results, diagnostics, counts, coverage }));
};
