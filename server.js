const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');

const ADMIN_PASS = process.env.ADMIN_PASS || 'admin123'; // đổi bằng: ADMIN_PASS=xxx node server.js
const PDF_PASS = process.env.PDF_PASS || 't3'; // mật khẩu cho học sinh tải PDF kết quả (đổi bằng env PDF_PASS)
const EXAM = 'exam.json', RESULTS = 'results.json', GSHEET_CONFIG = 'gsheet_config.json';
const read = (f, d) => { try { return JSON.parse(fs.readFileSync(f)); } catch { return d; } };
const write = (f, v) => fs.writeFileSync(f, JSON.stringify(v, null, 1));

function getGSheetConfig() {
  const fileCfg = read(GSHEET_CONFIG, {});
  const envUrl = (process.env.GSHEET_WEBHOOK_URL || '').trim();
  const fileUrl = (fileCfg && fileCfg.webhookUrl ? String(fileCfg.webhookUrl) : '').trim();
  const webhookUrl = envUrl || fileUrl;
  const secret = (process.env.GSHEET_SECRET || (fileCfg && fileCfg.secret) || '').trim();
  return {
    webhookUrl,
    secret,
    source: envUrl ? 'env' : (fileUrl ? 'admin' : 'none')
  };
}

async function postToGoogleSheet(payload) {
  const { webhookUrl, secret } = getGSheetConfig();
  if (!webhookUrl) {
    return { ok: false, skipped: true, error: 'Chưa cấu hình Google Sheet Webhook URL' };
  }
  const bodyObj = secret ? { ...payload, secret } : payload;
  const resp = await fetch(webhookUrl, {
    method: 'POST',
    redirect: 'follow',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify(bodyObj),
    signal: AbortSignal.timeout(10000)
  });
  const text = await resp.text();
  try {
    return JSON.parse(text);
  } catch {
    return {
      ok: false,
      error: `Google Apps Script trả về không phải JSON (HTTP ${resp.status}). Kiểm tra lại quyền truy cập Web App là "Anyone / Bất kỳ ai".`
    };
  }
}

const { spawn } = require('child_process');
const os = require('os');
const MODEL = process.env.MODEL; // tuỳ chọn, vd: MODEL=haiku

const SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    questions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          q: { type: 'string', description: 'Nội dung câu hỏi' },
          opts: { type: 'array', items: { type: 'string' }, description: '2-4 đáp án, không kèm chữ A/B/C/D' },
          a: { type: 'string', enum: ['A', 'B', 'C', 'D'], description: 'Đáp án đúng' },
          why: { type: 'string', description: 'Lời giải ngắn gọn: vì sao đáp án đúng là đúng và vì sao các đáp án còn lại sai' }
        },
        required: ['q', 'opts', 'a', 'why']
      }
    }
  },
  required: ['title', 'questions']
};

// Gửi chính file PDF cho AI qua `claude -p` (AI tự đọc PDF kể cả công thức, hình; dùng tài khoản Claude Code đã đăng nhập).
// Không dùng text trích sẵn vì mất ký hiệu toán/hình nên AI bỏ sót câu.
function parse(buffer) {
  const dir = fs.mkdtempSync(os.tmpdir() + '/quiz-');
  fs.writeFileSync(dir + '/de.pdf', buffer);
  const prompt =
    'Dùng công cụ Read đọc file de.pdf trong thư mục hiện tại (nếu trên 20 trang thì đọc từng đợt bằng tham số pages) rồi viết thành đề thi trắc nghiệm cho học sinh, giữ nguyên ngôn ngữ của tài liệu. ' +
    'Đọc cả công thức và hình vẽ trong PDF. ' +
    'CHỈ lấy câu trắc nghiệm, bỏ qua hoàn toàn phần tự luận (kể cả khi PDF có). ' +
    'Phải lấy ĐỦ TẤT CẢ câu trắc nghiệm có trong PDF, không được bỏ sót câu nào, kể cả câu có công thức hay hình vẽ; đếm lại số câu trước khi trả kết quả. ' +
    'Câu dựa vào hình thì mô tả hình bằng lời trong nội dung câu hỏi để học sinh làm được mà không cần hình. ' +
    'Nếu PDF đã có câu hỏi thì giữ nguyên câu hỏi và đáp án có sẵn; nếu không có đáp án thì tự giải để chọn đáp án đúng; ' +
    'nếu PDF chỉ là tài liệu kiến thức thì tự soạn câu hỏi bám sát nội dung. Công thức viết dạng text/Unicode dễ đọc (vd: 3/5, √7, ∈ ℚ, 50°). ' +
    'Mỗi câu phải có lời giải ngắn gọn giải thích vì sao đáp án đúng là đúng và vì sao các đáp án khác sai.';
  const args = ['-p', prompt, '--output-format', 'json', '--json-schema', JSON.stringify(SCHEMA), '--tools', 'Read', '--allowedTools', 'Read', '--no-session-persistence'];
  if (MODEL) args.push('--model', MODEL);
  return new Promise((resolve, reject) => {
    const p = spawn('claude', args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    const done = f => v => { clearTimeout(timer); fs.rmSync(dir, { recursive: true, force: true }); f(v); };
    const ok = done(resolve), fail = done(reject);
    const timer = setTimeout(() => { p.kill(); fail(new Error('AI quá thời gian (10 phút)')); }, 600000);
    p.stdout.on('data', d => out += d);
    p.stderr.on('data', d => err += d);
    p.on('error', fail);
    p.on('close', () => {
      try {
        const j = JSON.parse(out);
        if (j.is_error) throw new Error(j.result);
        const exam = j.structured_output || JSON.parse(j.result);
        const qs = (exam.questions || []).filter(q => q.opts?.length >= 2 && 'ABCD'.includes(q.a));
        ok({ title: exam.title, questions: qs.map((q, i) => ({ n: i + 1, ...q, q: q.q.replace(/^\s*Câu\s*\d+\s*[.:)]\s*/i, '') })) });
      } catch (e) { fail(new Error(e.message + (err ? ' | ' + err.slice(0, 200) : ''))); }
    });
  });
}

const app = express();
app.use(express.json());

// Phục vụ trang chủ: tự động nhận index.html dù nằm ở thư mục public/ hay thư mục gốc
app.get('/', (req, res) => {
  const rootIndex = path.join(__dirname, 'index.html');
  const pubIndex = path.join(__dirname, 'public', 'index.html');
  if (fs.existsSync(rootIndex) && fs.existsSync(pubIndex)) {
    const rootStat = fs.statSync(rootIndex);
    const pubStat = fs.statSync(pubIndex);
    return res.sendFile(rootStat.mtimeMs >= pubStat.mtimeMs ? rootIndex : pubIndex);
  }
  if (fs.existsSync(pubIndex)) return res.sendFile(pubIndex);
  if (fs.existsSync(rootIndex)) return res.sendFile(rootIndex);
  res.send('Lớp Toán Thầy Trịnh');
});

app.use(express.static('public'));
app.use(express.static(__dirname));
const up = multer({ limits: { fileSize: 20e6 } });

const needAdmin = (req, res, next) =>
  req.get('x-admin') === ADMIN_PASS ? next() : res.status(401).json({ error: 'Sai mật khẩu giáo viên' });

app.post('/api/verify-pdf-pass', (req, res) => {
  const pass = String((req.body && req.body.password) || '').trim();
  if (pass === PDF_PASS) {
    return res.json({ ok: true });
  }
  return res.status(401).json({ error: 'Mật khẩu tải PDF không đúng! Em hãy liên hệ Thầy Trịnh để nhận mật khẩu nhé.' });
});

app.post('/api/upload', needAdmin, up.single('pdf'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Chưa chọn file PDF' });
    
    // Lưu file PDF vào thư mục "Các file để tạo bài thi"
    const uploadDir = path.join(__dirname, '..', 'Các file để tạo bài thi');
    if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
    const targetPath = path.join(uploadDir, req.file.originalname);
    fs.writeFileSync(targetPath, req.file.buffer);

    // Lưu thông tin file vừa tải lên
    write('latest_upload.json', {
      name: req.file.originalname,
      path: targetPath,
      uploadedAt: new Date().toISOString(),
      customTitle: req.body.title || ''
    });

    res.json({
      saved: true,
      filename: req.file.originalname,
      message: `Đã lưu file "${req.file.originalname}" thành công! Thầy hãy nhắn em trong chat: "Hãy tạo đề từ file tôi vừa upload" để em đọc, vẽ hình và nạp đề ngay cho thầy nhé!`
    });
  } catch (e) { res.status(500).json({ error: 'Lỗi tải lên file: ' + e.message }); }
});

app.post('/api/upload-json', needAdmin, up.single('file'), (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Chưa chọn file JSON' });
    let data;
    try {
      data = JSON.parse(req.file.buffer.toString('utf8'));
    } catch {
      return res.status(400).json({ error: 'File không đúng định dạng JSON hợp lệ' });
    }
    if (!data || typeof data !== 'object' || !Array.isArray(data.questions) || data.questions.length === 0) {
      return res.status(400).json({ error: 'File JSON thiếu danh sách câu hỏi ("questions") hoặc danh sách rỗng' });
    }

    const customTitle = String((req.body && req.body.title) || '').trim();
    const baseName = path.basename(req.file.originalname, path.extname(req.file.originalname));
    if (customTitle) data.title = customTitle;
    if (!data.title) data.title = baseName;

    const rawId = String(data.id || baseName || ('exam-' + Date.now())).trim();
    const safeId = rawId
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/g, 'd').replace(/Đ/g, 'D')
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '') || ('exam-' + Date.now());

    const grade = Number(data.grade) || 8;
    data.id = safeId;
    data.grade = grade;
    data.gradeName = data.gradeName || `Khối ${grade}`;

    const targetPath = path.join(EXAMS_DIR, `${safeId}.json`);
    fs.writeFileSync(targetPath, JSON.stringify(data, null, 2), 'utf8');

    res.json({
      ok: true,
      id: safeId,
      title: data.title,
      grade,
      count: data.questions.length,
      message: `Đã nạp đề "${data.title}" (${data.gradeName}, ${data.questions.length} câu) lên web thành công!`
    });
  } catch (e) {
    res.status(500).json({ error: 'Lỗi nạp file JSON: ' + e.message });
  }
});

const EXAMS_DIR = path.join(__dirname, 'exams');
if (!fs.existsSync(EXAMS_DIR)) fs.mkdirSync(EXAMS_DIR, { recursive: true });

// Auto-seed Toán 7 nếu chưa có
const toan7File = path.join(EXAMS_DIR, 'toan-7-gk1.json');
if (!fs.existsSync(toan7File)) {
  write(toan7File, {
 "id": "toan-7-gk1",
 "grade": 7,
 "gradeName": "Khối 7",
 "title": "Ôn tập giữa kì 1 Toán 7 - THCS Nguyễn Huệ",
 "description": "Số hữu tỉ, số thực, góc kề bù & đường thẳng song song (12 câu chuẩn kiến thức)",
 "questions": [
  {
   "n": 1,
   "q": "Khẳng định nào sau đây là đúng?",
   "opts": [
    "4 ∉ ℕ",
    "-2,3 ∈ ℤ",
    "5/4 ∉ ℚ",
    "7 ∈ ℚ"
   ],
   "a": "D",
   "why": "7 là số nguyên, mà mọi số nguyên đều là số hữu tỉ (7 = 7/1) nên 7 ∈ ℚ là khẳng định đúng."
  },
  {
   "n": 2,
   "q": "Tập hợp số hữu tỉ kí hiệu là:",
   "opts": [
    "ℕ",
    "ℤ",
    "ℚ",
    "ℝ"
   ],
   "a": "C",
   "why": "Tập hợp các số hữu tỉ được kí hiệu chuẩn là ℚ."
  },
  {
   "n": 3,
   "q": "Số đối của số hữu tỉ 3,5 là:",
   "opts": [
    "5,3",
    "-3,5",
    "-5,3",
    "3"
   ],
   "a": "B",
   "why": "Hai số đối nhau có tổng bằng 0. Số đối của a là -a, vậy số đối của 3,5 là -3,5."
  },
  {
   "n": 4,
   "q": "Cho các số hữu tỉ: -3/19; 7/19; -9/19; 0. Sắp xếp các số trên theo thứ tự giảm dần là:",
   "opts": [
    "-3/19; -9/19; 0; 7/19",
    "-9/19; -3/19; 0; 7/19",
    "7/19; 0; -3/19; -9/19",
    "7/19; 0; -9/19; -3/19"
   ],
   "a": "C",
   "why": "Vì 7/19 > 0 > -3/19 > -9/19 nên khi sắp xếp giảm dần từ lớn đến bé, thứ tự đúng là 7/19; 0; -3/19; -9/19."
  },
  {
   "n": 5,
   "q": "Căn bậc hai số học của 7 được kí hiệu là:",
   "opts": [
    "7",
    "√7",
    "7²",
    "-√7"
   ],
   "a": "B",
   "why": "Căn bậc hai số học của số dương a được kí hiệu là √a. Vậy với 7 kí hiệu là √7."
  },
  {
   "n": 6,
   "q": "Số nào sau đây là số vô tỉ?",
   "opts": [
    "√6",
    "3/5",
    "0",
    "-1,2"
   ],
   "a": "A",
   "why": "6 không phải là số chính phương nên √6 là số thập phân vô hạn không tuần hoàn (số vô tỉ). Các số còn lại đều là số hữu tỉ."
  },
  {
   "n": 7,
   "q": "Trong các khẳng định sau, khẳng định nào là đúng?",
   "opts": [
    "0,3(29) là số thập phân vô hạn không tuần hoàn",
    "√5 là số hữu tỉ",
    "0,123 là số thập phân vô hạn tuần hoàn",
    "√3 là số vô tỉ"
   ],
   "a": "D",
   "why": "√3 là số vô tỉ vì 3 không phải số chính phương. 0,3(29) là số thập phân vô hạn tuần hoàn chu kỳ 29; √5 là số vô tỉ; 0,123 là số thập phân hữu hạn."
  },
  {
   "n": 8,
   "q": "|+3,21| bằng:",
   "opts": [
    "-3,21",
    "3,21",
    "3",
    "3,12"
   ],
   "a": "B",
   "why": "Giá trị tuyệt đối của một số dương bằng chính nó: |+3,21| = 3,21."
  },
  {
   "n": 9,
   "q": "Điền một cụm từ thích hợp vào chỗ trống: 'Qua một điểm nằm ngoài đường thẳng, … đường thẳng song song với đường thẳng đã cho'.",
   "opts": [
    "chỉ có một",
    "có hai",
    "có ba",
    "có vô số"
   ],
   "a": "A",
   "why": "Theo tiên đề Euclid về đường thẳng song song: Qua một điểm nằm ngoài đường thẳng chỉ có một đường thẳng song song với đường thẳng đã cho."
  },
  {
   "n": 10,
   "q": "Cho đường thẳng xy đi qua điểm O và tia Oa nằm giữa hai tia Ox, Oy. Khẳng định nào sau đây là đúng?",
   "opts": [
    "aOy và xOy là hai góc kề bù",
    "aOy và xOa là hai góc kề bù",
    "xOa và xOy là hai góc kề bù",
    "aOy và xOa là hai góc đối đỉnh"
   ],
   "a": "B",
   "why": "Hai góc aOy và xOa có chung cạnh Oa và hai cạnh Ox, Oy là hai tia đối nhau tạo thành góc bẹt xOy nên chúng là hai góc kề bù."
  },
  {
   "n": 11,
   "q": "Hai đường thẳng mm' và nn' cắt nhau tại O. Góc đối đỉnh với góc m'On là:",
   "opts": [
    "mOn",
    "m'On'",
    "mOn'",
    "mOm'"
   ],
   "a": "C",
   "why": "Tia Om là tia đối của Om', tia On' là tia đối của On, do đó góc đối đỉnh với góc m'On là góc mOn'."
  },
  {
   "n": 12,
   "q": "Biết góc xOm = 100°, Ot là tia phân giác của góc xOm. Số đo của góc tOm bằng bao nhiêu?",
   "opts": [
    "150°",
    "100°",
    "50°",
    "25°"
   ],
   "a": "C",
   "why": "Vì Ot là tia phân giác của góc xOm nên số đo góc tOm = góc xOm / 2 = 100° / 2 = 50°."
  }
 ]
});
}

// Auto-seed Toán 8 từ exam.json nếu chưa có
const toan8File = path.join(EXAMS_DIR, 'toan-8-tu-giac.json');
if (!fs.existsSync(toan8File)) {
  const rootExam = read(EXAM);
  if (rootExam && rootExam.questions) {
    write(toan8File, {
      id: 'toan-8-tu-giac',
      grade: 8,
      gradeName: 'Khối 8',
      title: rootExam.title || 'Đấu trường tư duy trắc nghiệm Toán - Tứ Giác Hình Học 8',
      description: 'Hình thoi & Hình vuông - 40 câu trắc nghiệm kèm hình vẽ chuẩn mực SGK',
      questions: rootExam.questions
    });
  }
}

function detectExamCategory(data, idFallback) {
  if (data && data.category) return data.category;
  const text = `${data && data.title ? data.title : ''} ${idFallback || ''}`.toLowerCase();
  if (/giữa\s*(học\s*)?k[ìy]\s*1|\bgk1\b/.test(text)) return 'gk1';
  if (/giữa\s*(học\s*)?k[ìy]\s*2|\bgk2\b/.test(text)) return 'gk2';
  if (/cuối\s*(học\s*)?k[ìy]\s*2|học\s*k[ìy]\s*2|\bck2\b|\bhk2\b/.test(text)) return 'ck2';
  if (/cuối\s*(học\s*)?k[ìy]\s*1|học\s*k[ìy]\s*1|\bck1\b|\bhk1\b/.test(text)) return 'ck1';
  return 'chapter';
}

const CATEGORY_ORDER = { chapter: 1, gk1: 2, ck1: 3, gk2: 4, ck2: 5 };

function getAllExamsMeta() {
  const list = [];
  if (fs.existsSync(EXAMS_DIR)) {
    const files = fs.readdirSync(EXAMS_DIR).filter(f => f.endsWith('.json'));
    for (const f of files) {
      const data = read(path.join(EXAMS_DIR, f));
      if (data && data.title && data.questions) {
        const id = data.id || f.replace('.json', '');
        list.push({
          id,
          grade: data.grade || 8,
          gradeName: data.gradeName || `Khối ${data.grade || 8}`,
          category: detectExamCategory(data, id),
          title: data.title,
          description: data.description || '',
          count: data.questions.length
        });
      }
    }
  }

  // Quét thêm các file toan-*.json ở thư mục gốc (phòng trường hợp thầy tải trực tiếp lên GitHub root)
  try {
    const rootFiles = fs.readdirSync(__dirname).filter(f => f.startsWith('toan-') && f.endsWith('.json'));
    for (const f of rootFiles) {
      const data = read(path.join(__dirname, f));
      const id = (data && data.id) || f.replace('.json', '');
      if (data && data.title && data.questions && !list.find(item => item.id === id)) {
        list.push({
          id,
          grade: data.grade || 7,
          gradeName: data.gradeName || `Khối ${data.grade || 7}`,
          category: detectExamCategory(data, id),
          title: data.title,
          description: data.description || '',
          count: data.questions.length
        });
      }
    }
  } catch (e) {}

  // Đảm bảo bài kiểm tra Khối 8 (Tứ giác) từ exam.json luôn có mặt nếu chưa có
  if (!list.find(item => item.id === 'toan-8-tu-giac' || item.grade === 8)) {
    const e = read(EXAM);
    if (e && e.title) {
      list.push({
        id: 'toan-8-tu-giac',
        grade: 8,
        gradeName: 'Khối 8',
        category: 'chapter',
        title: e.title || 'Đấu trường tư duy trắc nghiệm Toán - Tứ Giác Hình Học 8',
        description: 'Hình thoi & Hình vuông - 40 câu trắc nghiệm kèm hình vẽ chuẩn mực SGK',
        count: e.questions ? e.questions.length : 0
      });
    }
  }

  return list.sort((a, b) => {
    if (a.grade !== b.grade) return a.grade - b.grade;
    const ca = CATEGORY_ORDER[a.category] || 99;
    const cb = CATEGORY_ORDER[b.category] || 99;
    if (ca !== cb) return ca - cb;
    return String(a.title).localeCompare(String(b.title), 'vi', { numeric: true, sensitivity: 'base' });
  });
}

function getExamById(id) {
  if (id) {
    const directRoot = path.join(__dirname, `${id}.json`);
    if (fs.existsSync(directRoot)) return read(directRoot);
    if (fs.existsSync(EXAMS_DIR)) {
      const directPath = path.join(EXAMS_DIR, `${id}.json`);
      if (fs.existsSync(directPath)) return read(directPath);
      const files = fs.readdirSync(EXAMS_DIR).filter(f => f.endsWith('.json'));
      for (const f of files) {
        const data = read(path.join(EXAMS_DIR, f));
        if (data && data.id === id) return data;
      }
    }
  }
  const toan8 = path.join(EXAMS_DIR, 'toan-8-tu-giac.json');
  if (fs.existsSync(toan8)) return read(toan8);
  return read(EXAM);
}

app.get('/api/exams', (_, res) => {
  res.json(getAllExamsMeta());
});

app.get('/api/exam', (req, res) => {
  const e = getExamById(req.query.id);
  if (!e) return res.status(404).json({ error: 'Chưa có đề thi' });
  res.json({
    id: e.id,
    grade: e.grade,
    gradeName: e.gradeName || `Khối ${e.grade}`,
    title: e.title,
    description: e.description || '',
    questions: (e.questions || []).map(q => ({
      n: q.n,
      type: q.type || 'mc',
      q: q.q,
      opts: q.opts || [],
      items: (q.items || []).map(it => ({ id: it.id, text: it.text })),
      unit: q.unit || '',
      svg: q.svg || ''
    }))
  });
});

app.post('/api/submit', (req, res) => {
  const { examId, name, cls, answers } = req.body || {};
  const e = getExamById(examId);
  if (!e) return res.status(404).json({ error: 'Không tìm thấy đề thi' });
  if (!name || !cls) return res.status(400).json({ error: 'Thiếu họ tên / lớp' });

  const norm = s => String(s || '').trim().replace(/,/g, '.').replace(/\s+/g, '').toLowerCase();
  const parseNumericAnswer = s => {
    const clean = norm(s);
    if (!clean) return NaN;
    const fracMatch = clean.match(/^([+-]?(?:\d+(?:\.\d+)?|\.\d+))\/([+-]?(?:\d+(?:\.\d+)?|\.\d+))$/);
    if (fracMatch) {
      const num = Number(fracMatch[1]);
      const den = Number(fracMatch[2]);
      if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0) return NaN;
      return num / den;
    }
    if (/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(clean)) {
      const val = Number(clean);
      return Number.isFinite(val) ? val : NaN;
    }
    return NaN;
  };

  let earnedScore = 0;
  const review = (e.questions || []).map(q => {
    const type = q.type || 'mc';
    const userAns = (answers || {})[q.n];
    let isCorrect = false;

    if (type === 'tf') {
      const items = q.items || [];
      const itemResults = items.map(it => {
        const userChoice = (userAns || {})[it.id] || '';
        const itCorrect = String(userChoice).toUpperCase() === String(it.a).toUpperCase();
        return {
          id: it.id,
          text: it.text,
          userChoice,
          correctAnswer: it.a,
          isCorrect: itCorrect,
          why: it.why || ''
        };
      });
      const correctCount = itemResults.filter(it => it.isCorrect).length;
      let qPoints = 0;
      if (items.length === 4) {
        if (correctCount === 4) qPoints = 1.0;
        else if (correctCount === 3) qPoints = 0.5;
        else if (correctCount === 2) qPoints = 0.25;
        else if (correctCount === 1) qPoints = 0.1;
      } else {
        qPoints = items.length > 0 ? (correctCount / items.length) : 0;
      }
      earnedScore += qPoints;
      isCorrect = correctCount === items.length;

      return {
        n: q.n,
        type: 'tf',
        isCorrect,
        points: qPoints,
        itemResults,
        why: q.why || ''
      };
    } else if (type === 'sa') {
      const uNorm = norm(userAns);
      const cNorm = norm(q.a);
      if (uNorm && cNorm) {
        if (uNorm === cNorm) {
          isCorrect = true;
        } else {
          const uNum = parseNumericAnswer(uNorm);
          const cNum = parseNumericAnswer(cNorm);
          if (!isNaN(uNum) && !isNaN(cNum) && Math.abs(uNum - cNum) < 0.001) {
            isCorrect = true;
          }
        }
      }
      if (isCorrect) earnedScore += 1;
      return {
        n: q.n,
        type: 'sa',
        userChoice: userAns || '',
        a: q.a,
        isCorrect,
        why: q.why || ''
      };
    } else if (type === 'essay') {
      return {
        n: q.n,
        type: 'essay',
        why: q.why || ''
      };
    } else {
      isCorrect = String(userAns || '').toUpperCase() === String(q.a || '').toUpperCase();
      if (isCorrect) earnedScore += 1;
      return {
        n: q.n,
        type: 'mc',
        userChoice: userAns || '',
        a: q.a,
        isCorrect,
        why: q.why || ''
      };
    }
  });

  const finalScore = Math.round(earnedScore * 10) / 10;
  const gradableCount = (e.questions || []).filter(q => (q.type || 'mc') !== 'essay').length;
  const total = gradableCount > 0 ? gradableCount : (e.questions || []).length;

  const correctParts = [];
  const wrongParts = [];
  const details = review.map(r => {
    if (r.type === 'essay') {
      return { n: r.n, type: 'essay' };
    }
    if (r.type === 'tf') {
      const items = (r.itemResults || []).map(it => ({
        id: it.id,
        ok: !!it.isCorrect,
        user: it.userChoice || 'Trống',
        ans: it.correctAnswer
      }));
      const okIds = items.filter(it => it.ok).map(it => it.id);
      const badItems = items.filter(it => !it.ok);
      if (okIds.length === items.length && items.length > 0) {
        correctParts.push(String(r.n));
      } else if (okIds.length > 0) {
        correctParts.push(`${r.n}(${okIds.join(',')})`);
      }
      badItems.forEach(it => {
        wrongParts.push(`${r.n}${it.id} (${it.user}→${it.ans})`);
      });
      return { n: r.n, type: 'tf', ok: !!r.isCorrect, points: r.points, items };
    }
    const userVal = r.userChoice ? String(r.userChoice) : 'Trống';
    if (r.isCorrect) {
      correctParts.push(String(r.n));
    } else {
      wrongParts.push(`${r.n} (${userVal}→${r.a})`);
    }
    return { n: r.n, type: r.type, ok: !!r.isCorrect, user: userVal, ans: r.a };
  });

  const correctText = correctParts.length ? correctParts.join(', ') : 'Không có';
  const wrongText = wrongParts.length ? wrongParts.join('; ') : 'Không có (Đúng hết!)';

  const record = {
    examId: e.id || examId || '',
    examTitle: e.title,
    grade: e.grade || 8,
    gradeName: e.gradeName || `Khối ${e.grade || 8}`,
    name,
    cls,
    score: finalScore,
    total,
    correctText,
    wrongText,
    details,
    at: new Date().toISOString()
  };

  const all = read(RESULTS, []);
  const nowMs = Date.now();
  const isDuplicate = all.some(item => {
    if (!item || !item.at) return false;
    const diff = nowMs - new Date(item.at).getTime();
    return diff >= 0 && diff < 15000 &&
      String(item.examId || '') === String(record.examId || '') &&
      String(item.name || '').trim() === String(record.name || '').trim() &&
      String(item.cls || '').trim() === String(record.cls || '').trim() &&
      item.score === record.score &&
      String(item.wrongText || '') === String(record.wrongText || '');
  });

  if (!isDuplicate) {
    all.push(record);
    write(RESULTS, all);

    // Tự động đẩy kết quả sang Google Sheet theo từng Khối (không làm chậm phản hồi học sinh)
    postToGoogleSheet({ action: 'append', record })
      .then(r => { if (r && !r.ok && !r.skipped) console.error('[GSheet sync error]', r.error); })
      .catch(err => console.error('[GSheet sync exception]', err.message));
  }

  res.json({
    score: finalScore,
    total,
    review
  });
});

app.get('/api/admin/gsheet', needAdmin, (_, res) => {
  const cfg = getGSheetConfig();
  res.json({
    configured: !!cfg.webhookUrl,
    source: cfg.source,
    webhookUrl: cfg.webhookUrl
  });
});

app.post('/api/admin/gsheet', needAdmin, (req, res) => {
  const webhookUrl = String((req.body && req.body.webhookUrl) || '').trim();
  const secret = String((req.body && req.body.secret) || '').trim();
  if (webhookUrl && !webhookUrl.startsWith('https://')) {
    return res.status(400).json({ error: 'Link Google Apps Script phải bắt đầu bằng https://' });
  }
  write(GSHEET_CONFIG, { webhookUrl, secret });
  res.json({
    ok: true,
    configured: !!webhookUrl,
    message: webhookUrl
      ? 'Đã lưu link Google Sheet thành công! Thầy bấm "Kiểm Tra Kết Nối" để xác nhận ngay nhé.'
      : 'Đã xóa link Google Sheet lưu tạm.'
  });
});

app.post('/api/admin/gsheet/test', needAdmin, async (_, res) => {
  try {
    const r = await postToGoogleSheet({ action: 'test' });
    if (!r.ok) return res.status(400).json({ error: r.error || 'Kết nối thất bại' });
    res.json(r);
  } catch (e) {
    res.status(500).json({ error: 'Lỗi kết nối Google Sheet: ' + e.message });
  }
});

app.post('/api/admin/gsheet/sync', needAdmin, async (_, res) => {
  try {
    const all = read(RESULTS, []);
    if (!all.length) return res.status(400).json({ error: 'Hiện chưa có kết quả nào trên server để đồng bộ.' });
    const r = await postToGoogleSheet({ action: 'sync_batch', records: all });
    if (!r.ok) return res.status(400).json({ error: r.error || 'Đồng bộ thất bại' });
    res.json(r);
  } catch (e) {
    res.status(500).json({ error: 'Lỗi đồng bộ Google Sheet: ' + e.message });
  }
});

app.get('/api/results', needAdmin, (_, res) => res.json(read(RESULTS, [])));

app.post('/api/results/clear', needAdmin, (_, res) => {
  write(RESULTS, []);
  res.json({ ok: true, message: 'Đã xóa toàn bộ kết quả' });
});

app.delete('/api/results/:idx', needAdmin, (req, res) => {
  const all = read(RESULTS, []);
  const idx = parseInt(req.params.idx, 10);
  if (!isNaN(idx) && idx >= 0 && idx < all.length) {
    all.splice(idx, 1);
    write(RESULTS, all);
    return res.json({ ok: true });
  }
  res.status(400).json({ error: 'Không tìm thấy dòng kết quả cần xóa' });
});

app.delete('/api/exams/:id', needAdmin, (req, res) => {
  const { id } = req.params;
  if (!id) return res.status(400).json({ error: 'Thiếu mã bài thi' });

  let deleted = false;
  if (fs.existsSync(EXAMS_DIR)) {
    const directPath = path.join(EXAMS_DIR, `${id}.json`);
    if (fs.existsSync(directPath)) {
      try { fs.unlinkSync(directPath); deleted = true; } catch (e) {}
    } else {
      const files = fs.readdirSync(EXAMS_DIR).filter(f => f.endsWith('.json'));
      for (const f of files) {
        const filePath = path.join(EXAMS_DIR, f);
        const data = read(filePath);
        if (data && data.id === id) {
          try { fs.unlinkSync(filePath); deleted = true; } catch (e) {}
          break;
        }
      }
    }
  }

  if (deleted) {
    return res.json({ ok: true, message: 'Đã xóa bài kiểm tra thành công!' });
  }
  res.status(404).json({ error: 'Không tìm thấy bài kiểm tra để xóa' });
});

app.listen(process.env.PORT || 3000, () => console.log('http://localhost:' + (process.env.PORT || 3000)));
