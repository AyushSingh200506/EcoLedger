const PDFDocument = require('pdfkit');
const fs = require('fs');
const M = 40, W = 515, PH = 842;
const C = { ink:'#0f172a', body:'#334155', mute:'#64748b', line:'#e2e8f0', soft:'#f8fafc', green:'#064e3b', teal:'#0f766e', mint:'#d1fae5', amber:'#b45309', amberBg:'#fef3c7', amberLine:'#fcd34d', s1:'#f59e0b', s2:'#3b82f6', s3:'#10b981', blueBg:'#dbeafe', blue:'#1d4ed8' };
const doc = new PDFDocument({ size:'A4', margin:M, bufferPages:true });
doc.pipe(fs.createWriteStream('passport_prototype.pdf'));

const need = h => { if (doc.y + h > PH - 60) { doc.addPage(); doc.y = M; } };
const reset = () => { doc.x = M; };
function pill(text, x, y, fg, bg, w) {
  doc.font('Helvetica-Bold').fontSize(7);
  const tw = w || doc.widthOfString(text) + 12;
  doc.roundedRect(x, y, tw, 12, 6).fill(bg);
  doc.fillColor(fg).text(text, x, y + 3, { width: tw, align:'center', lineBreak:false });
  return tw;
}
function h2(t) { need(40); doc.moveDown(0.3); reset(); doc.font('Helvetica-Bold').fontSize(12).fillColor(C.green).text(t, M, doc.y); const y = doc.y + 3; doc.moveTo(M, y).lineTo(M + 28, y).lineWidth(2).strokeColor(C.s3).stroke(); doc.y = y + 8; reset(); }

// ---------- Header band ----------
doc.rect(0, 0, 595, 112).fill(C.green);
doc.fillColor('#a7f3d0').font('Helvetica-Bold').fontSize(8).text('ECOLEDGER  ·  SUPPLIER CARBON PASSPORT', M, 28, { characterSpacing:1 });
doc.fillColor('#fff').font('Helvetica-Bold').fontSize(22).text('MH Manufacturing Pvt. Ltd.', M, 44);
doc.fillColor('#d1fae5').font('Helvetica').fontSize(9).text('Metal Components  ·  Mumbai, Maharashtra, India  ·  Small MSME', M, 74);
doc.fillColor('#d1fae5').fontSize(9).text('Reporting period 2026-04   ·   Generated 2026-12-22   ·   Report ID 6b2a1768c33b23261ea83877', M, 90);
pill('SELF-REPORTED ESTIMATE · NOT THIRD-PARTY VERIFIED', 595 - M - 232, 26, C.amber, C.amberBg, 232);

// ---------- KPI cards ----------
let y = 130;
const cw = (W - 3*10) / 4;
const cards = [
  ['TOTAL EMISSIONS', '9,651.78', 'kg CO2e  (9.65 tonnes)'],
  ['SCOPE 1 + 2', '5,301.78', 'kg CO2e  (direct fuel + power)'],
  ['CARBON INTENSITY', '1.9304', 'kg CO2e per piece (assumed*)'],
  ['DATA QUALITY', '5 invoices', '3 use unverified factors']
];
cards.forEach((c, i) => {
  const x = M + i*(cw+10);
  doc.roundedRect(x, y, cw, 70, 6).lineWidth(0.8).fillAndStroke(C.soft, C.line);
  doc.fillColor(C.mute).font('Helvetica-Bold').fontSize(6.5).text(c[0], x+10, y+10, { width: cw-20, characterSpacing:0.4 });
  doc.fillColor(C.ink).font('Helvetica-Bold').fontSize(i===3?15:19).text(c[1], x+10, y+25, { width: cw-20, lineBreak:false });
  doc.fillColor(C.mute).font('Helvetica').fontSize(7.5).text(c[2], x+10, y+51, { width: cw-20 });
});

// ---------- Scope bar ----------
y += 88;
doc.fillColor(C.ink).font('Helvetica-Bold').fontSize(9).text('Where the emissions come from', M, y);
y += 16;
const parts = [['Scope 1  Direct fuel', 1926.78, 19.96, C.s1], ['Scope 2  Grid electricity', 3375, 34.97, C.s2], ['Scope 3  Purchased materials', 4350, 45.07, C.s3]];
let bx = M;
parts.forEach((p, i) => { const w = W * p[2] / 100; doc.rect(bx, y, w, 16).fill(p[3]); doc.fillColor('#fff').font('Helvetica-Bold').fontSize(8).text(p[2].toFixed(1)+'%', bx, y+4, { width:w, align:'center', lineBreak:false }); bx += w; });
y += 24;
parts.forEach((p, i) => { const x = M + i*(W/3); doc.rect(x, y+2, 7, 7).fill(p[3]); doc.fillColor(C.body).font('Helvetica-Bold').fontSize(7.5).text(p[0], x+12, y, { lineBreak:false }); doc.fillColor(C.mute).font('Helvetica').text(p[1].toLocaleString('en-US')+' kg', x+12, y+10, { lineBreak:false }); });
y += 32;

// ---------- Read this first ----------
doc.roundedRect(M, y, W, 74, 6).lineWidth(0.8).fillAndStroke(C.amberBg, C.amberLine);
doc.fillColor(C.amber).font('Helvetica-Bold').fontSize(8.5).text('Read this first', M+12, y+9);
const notes = [
  'Diesel uses a UK (DESNZ 2026) secondary factor, not an India-specific one.',
  'LPG and both steel factors are reference values whose sources are still pending verification (marked Unverified).',
  '* Carbon intensity uses rated capacity (5,000 pieces) because actual monthly production was not reported.',
  'This is a self-reported estimate. It has not been audited or verified by any third party.'
];
doc.fillColor('#78350f').font('Helvetica').fontSize(8);
notes.forEach((n, i) => doc.text('•  ' + n, M+12, y+23+i*11.5, { width: W-24, lineBreak:false }));
doc.y = y + 90; reset();

// ---------- Ledger ----------
h2('Activity ledger');
const cols = [62, 112, 66, 82, 30, 78, 85];
const hdr = ['Date', 'Activity', 'Quantity', 'Factor', 'Ref', 'Factor status', 'CO2e (kg)'];
function row(cells, i, header) {
  const rowH = header ? 20 : 30;
  need(rowH + 4); const ry = doc.y;
  if (header) doc.rect(M, ry, W, rowH).fill(C.green); else if (i % 2) doc.rect(M, ry, W, rowH).fill(C.soft);
  let x = M;
  cells.forEach((c, k) => {
    if (header) { doc.fillColor('#fff').font('Helvetica-Bold').fontSize(7.5).text(c, x+6, ry+6, { width: cols[k]-12, align: k===6?'right':'left', lineBreak:false }); }
    else if (k === 5) { const st = c; if (st.startsWith('Unver')) pill('Unverified', x+6, ry+9, C.amber, C.amberBg); else pill(st, x+6, ry+9, '#065f46', C.mint); }
    else if (k === 0) { doc.fillColor(C.body).font('Helvetica').fontSize(8).text(c[0], x+6, ry+(c[1]?7:11), { width: cols[k]-8, lineBreak:false }); if (c[1]) doc.fillColor(C.amber).fontSize(6.5).text(c[1], x+6, ry+17, { width: cols[k]-8, lineBreak:false }); }
    else if (k === 1) { doc.fillColor(C.ink).font('Helvetica-Bold').fontSize(8.5).text(c[0], x+6, ry+7, { width: cols[k]-10, lineBreak:false }); doc.fillColor(C.mute).font('Helvetica').fontSize(6.5).text(c[1], x+6, ry+18, { width: cols[k]-10, lineBreak:false }); }
    else { doc.fillColor(k===6?C.ink:C.body).font(k===6?'Helvetica-Bold':'Helvetica').fontSize(k===6?9:8).text(c, x+6, ry+11, { width: cols[k]-12, align: k===6?'right':'left', lineBreak:false }); }
    x += cols[k];
  });
  doc.y = ry + rowH; if (!header) doc.moveTo(M, doc.y).lineTo(M+W, doc.y).lineWidth(0.4).strokeColor(C.line).stroke(); reset();
}
row(hdr, 0, true);
const ledger = [
  [['2026-04-01','invoice date not found'], ['Grid electricity','Scope 2 · Pune Electricity Board'], '5,000 kWh', '0.675 /kWh', '[A]', 'Source checked', '3,375'],
  [['2026-04-08'], ['Diesel','Scope 1 · Bharat Petroleum'], '500 litre', '2.66155 /litre', '[B]', 'Checked (UK factor)', '1,330.78'],
  [['2026-04-10'], ['LPG','Scope 1 · HP Gas Industrial'], '200 kg', '2.98 /kg', '[C]', 'Unverified', '596*'],
  [['2026-04-12'], ['Virgin steel','Scope 3 · Tata Steel'], '2,000 kg', '1.85 /kg', '[D]', 'Unverified', '3,700*'],
  [['2026-04-15'], ['Recycled steel','Scope 3 · JSW Steel'], '1,000 kg', '0.65 /kg', '[D]', 'Unverified', '650*']
];
ledger.forEach((r, i) => row(r, i));
// total row
need(24); const ty = doc.y; doc.rect(M, ty, W, 22).fill(C.mint);
doc.fillColor(C.green).font('Helvetica-Bold').fontSize(9).text('Total', M+6, ty+7, { lineBreak:false }); doc.text('9,651.78 kg CO2e', M+W-170, ty+7, { width:164, align:'right', lineBreak:false });
doc.y = ty + 28; reset();
doc.fillColor(C.mute).font('Helvetica').fontSize(7).text('* Unverified factor – source pending.   Ref letters point to the factor sources table below.   Rejected: 0 · Incomplete: 0. Excluded records are never counted as zero.', M, doc.y, { width: W }); doc.moveDown(0.6); reset();

// ---------- Factor sources ----------
h2('Emission factor sources');
const fc = [26, 150, 62, 207, 70];
const fh = ['Ref', 'Factor (version)', 'Value', 'Source', 'Status'];
const fac = [
  ['[A]','Grid electricity (v13)','0.675 /kWh','CEA CO2 Baseline Database v22.0, FY 2025-26, weighted average','Checked'],
  ['[B]','Diesel (v10)','2.66155 /litre','UK Government GHG Conversion Factors 2026 (DESNZ/DEFRA), diesel 100% mineral. UK secondary factor.','Checked (UK)'],
  ['[C]','LPG (v1)','2.98 /kg','IPCC Guidelines for National GHG Inventories (reference)','Unverified'],
  ['[D]','Virgin steel (v1) and recycled steel (v1)','1.85 and 0.65 /kg','World Steel Association / GHG Protocol Cat 1 (reference)','Unverified']
];
function frow(cells, i, header) {
  doc.font('Helvetica').fontSize(7.5);
  const hh = header ? 18 : Math.max(24, doc.heightOfString(cells[3], { width: fc[3]-12 }) + 12);
  need(hh+2); const ry = doc.y;
  if (header) doc.rect(M, ry, W, hh).fill(C.teal); else if (i%2) doc.rect(M, ry, W, hh).fill(C.soft);
  let x = M;
  cells.forEach((c,k) => {
    if (header) doc.fillColor('#fff').font('Helvetica-Bold').fontSize(7.5).text(c, x+6, ry+5, { width: fc[k]-12, lineBreak:false });
    else if (k===4) { if (c.startsWith('Unver')) pill(c, x+6, ry+6, C.amber, C.amberBg); else pill(c, x+6, ry+6, '#065f46', C.mint); }
    else doc.fillColor(k===0?C.ink:C.body).font(k===0?'Helvetica-Bold':'Helvetica').fontSize(7.5).text(c, x+6, ry+6, { width: fc[k]-12 });
    x += fc[k];
  });
  doc.y = ry + hh; if (!header) doc.moveTo(M, doc.y).lineTo(M+W, doc.y).lineWidth(0.4).strokeColor(C.line).stroke(); reset();
}
frow(fh, 0, true); fac.forEach((r,i)=>frow(r,i));
doc.moveDown(0.8); reset();

// ---------- Supporting evidence ----------
h2('Supporting invoices');
doc.font('Helvetica').fontSize(8).fillColor(C.body);
['INV-001  Pune Electricity Board · electricity bill','INV-002  Bharat Petroleum · diesel','INV-003  HP Gas Industrial · LPG','INV-004  Tata Steel · virgin steel','INV-005  JSW Steel · recycled steel'].forEach(t => { doc.text(t + '   ', M, doc.y, { continued:true }); pill; doc.fillColor(C.teal).text('confirmed by user'); doc.fillColor(C.body); });
doc.moveDown(0.8); reset();

// ---------- Roadmap ----------
h2('Decarbonization ideas (roadmap, not commitments)');
doc.fillColor(C.mute).font('Helvetica').fontSize(7.5).text('Estimates with P10–P90 ranges. All assumptions are unverified. These are suggestions, not completed projects and not guaranteed results.', M, doc.y, { width:W }); doc.moveDown(0.5); reset();
const rc = [200, 70, 85, 80, 80];
const rh = ['Action', 'Cost (INR)', 'Saves / year', 'CO2 cut / year', 'Payback'];
const rec = [
  ['Compressed air leak audit & motor maintenance','20,000','55,800','2,823 kg','4.3 mo'],
  ['Source 40% EAF recycled steel','30,000','24,000','11,520 kg','15 mo'],
  ['Reduce diesel generator use (inverter + load scheduling)','80,000','1,62,000','4,791 kg','5.9 mo'],
  ['Install 15 kWp rooftop solar PV','7,20,000','2,01,600','14,175 kg','42.9 mo'],
  ['Reduce raw material scrap (nesting, reject control)','55,000','93,600','2,664 kg','7.1 mo']
];
function rrow(cells, i, header) {
  doc.font('Helvetica').fontSize(8);
  const hh = header ? 18 : Math.max(22, doc.heightOfString(cells[0], { width: rc[0]-12 }) + 16);
  need(hh+2); const ry = doc.y;
  if (header) doc.rect(M, ry, W, hh).fill(C.teal); else if (i%2) doc.rect(M, ry, W, hh).fill(C.soft);
  let x = M;
  cells.forEach((c,k) => {
    if (header) doc.fillColor('#fff').font('Helvetica-Bold').fontSize(7.5).text(c, x+6, ry+5, { width: rc[k]-12, align: k?'right':'left', lineBreak:false });
    else doc.fillColor(k===0?C.ink:C.body).font(k===0?'Helvetica-Bold':'Helvetica').fontSize(8).text(c, x+6, ry+(hh-8)/2-1, { width: rc[k]-12, align: k?'right':'left' });
    x += rc[k];
  });
  doc.y = ry + hh; if (!header) doc.moveTo(M, doc.y).lineTo(M+W, doc.y).lineWidth(0.4).strokeColor(C.line).stroke(); reset();
}
rrow(rh, 0, true); rec.forEach((r,i)=>rrow(r,i)); doc.moveDown(0.8); reset();

// ---------- Methodology & disclosures ----------
h2('Method and disclosures');
doc.font('Helvetica').fontSize(8).fillColor(C.body);
[
  'Method: emissions = activity data × emission factor (E = AD × EF). Scope 2 is location-based, following the GHG Protocol.',
  'Scope 3 covers purchased steel only, using quantity-based secondary industry-average factors.',
  'Covers only records confirmed by the user. Not included unless recorded: freight, commuting, business travel, capital goods, waste, product use and end-of-life.',
  'Diesel uses UK DESNZ 2026 secondary factors, not India-specific national factors.',
  'Production was not reported for this period, so carbon intensity uses rated capacity (assumed).'
].forEach(t => { need(24); doc.text('•  ' + t, M, doc.y, { width:W, indent:0 }); doc.moveDown(0.25); });

// footer
const r = doc.bufferedPageRange();
for (let i = r.start; i < r.start + r.count; i++) {
  doc.switchToPage(i); const mb = doc.page.margins.bottom; doc.page.margins.bottom = 0;
  doc.moveTo(M, PH-42).lineTo(M+W, PH-42).lineWidth(0.5).strokeColor(C.line).stroke();
  doc.fontSize(7).font('Helvetica').fillColor(C.mute).text('Supplier Carbon Passport · 6b2a1768c33b23261ea83877 · Self-reported estimate, not third-party verified', M, PH-34, { width: W-60, lineBreak:false });
  doc.text(`Page ${i+1} of ${r.count}`, M+W-60, PH-34, { width:60, align:'right', lineBreak:false });
  doc.page.margins.bottom = mb;
}
doc.end();
