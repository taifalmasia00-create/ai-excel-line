require('dotenv').config();
const express = require('express');
const session = require('express-session');
const rateLimit = require('express-rate-limit');
const cors = require('cors');
const multer = require('multer');
const XLSX = require('xlsx');
const fetch = require('node-fetch');
const { v4: uuidv4 } = require('uuid');
const path = require('path');
const fs = require('fs');

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash-lite';
const MIN_DELAY_MS = parseInt(process.env.MIN_DELAY_MS || '4200', 10);
const APP_PASSWORD = process.env.APP_PASSWORD || '';
const SESSION_SECRET = process.env.SESSION_SECRET || 'غيّر-الكلمة-دي-في-الانتاج';

app.use(session({
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    maxAge: 1000 * 60 * 60 * 12, // ١٢ ساعة
    httpOnly: true
  }
}));

// -------------------- الحماية بكلمة سر --------------------
// لو APP_PASSWORD فاضي، الموقع بيفضل مفتوح من غير حماية (مناسب للتجربة المحلية بس)
function requireAuth(req, res, next) {
  if (!APP_PASSWORD) return next();
  if (req.session && req.session.loggedIn) return next();
  if (req.path.startsWith('/api/')) {
    return res.status(401).json({ error: 'لازم تسجل دخول الأول' });
  }
  return res.redirect('/login.html');
}

app.post('/api/login', (req, res) => {
  const { password } = req.body || {};
  if (!APP_PASSWORD) return res.json({ ok: true });
  if (password === APP_PASSWORD) {
    req.session.loggedIn = true;
    return res.json({ ok: true });
  }
  return res.status(401).json({ error: 'كلمة السر غلط' });
});

app.post('/api/logout', (req, res) => {
  if (req.session) {
    req.session.destroy(() => res.json({ ok: true }));
  } else {
    res.json({ ok: true });
  }
});

app.get('/api/auth-status', (req, res) => {
  res.json({
    passwordRequired: !!APP_PASSWORD,
    loggedIn: !APP_PASSWORD || !!(req.session && req.session.loggedIn)
  });
});

// -------------------- تحديد معدل الطلبات (Rate Limiting) --------------------
// حماية ضد محاولات تخمين كلمة السر بشكل متكرر
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // ١٥ دقيقة
  max: 10,
  message: { error: 'محاولات دخول كتير أوي، جرب تاني بعد شوية' },
  standardHeaders: true,
  legacyHeaders: false
});

// حماية ضد استهلاك مفرط لعمليات الرفع والمعالجة (تستهلك موارد السيرفر ورصيد Gemini)
const heavyActionLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // ساعة
  max: parseInt(process.env.RATE_LIMIT_HEAVY_MAX || '20', 10),
  message: { error: 'وصلت للحد الأقصى من العمليات المسموحة في الساعة، جرب تاني بعد شوية' },
  standardHeaders: true,
  legacyHeaders: false
});

app.use('/api/login', loginLimiter);

const UPLOAD_DIR = path.join(__dirname, 'uploads');
const OUTPUT_DIR = path.join(__dirname, 'outputs');
[UPLOAD_DIR, OUTPUT_DIR].forEach(d => { if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true }); });

const RESULT_RETENTION_HOURS = parseFloat(process.env.RESULT_RETENTION_HOURS || '2');
const CLEANUP_INTERVAL_MS = 15 * 60 * 1000; // كل ١٥ دقيقة

const MAX_FILE_SIZE_MB = parseInt(process.env.MAX_FILE_SIZE_MB || '5', 10);
const MAX_ROWS = parseInt(process.env.MAX_ROWS || '1000', 10);

const upload = multer({
  dest: UPLOAD_DIR,
  limits: { fileSize: MAX_FILE_SIZE_MB * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowedExt = ['.xlsx', '.xls'];
    const ext = path.extname(file.originalname).toLowerCase();
    if (!allowedExt.includes(ext)) {
      return cb(new Error('نوع الملف غير مدعوم، لازم يكون .xlsx أو .xls'));
    }
    cb(null, true);
  }
});

// تخزين الوظائف (Jobs) في الذاكرة - كافي للمشروع ده، لو حبيت تطوره بعدين حط قاعدة بيانات
const jobs = {}; // jobId -> { status, total, processed, filePath, headers, rows, resultFilePath, error }

// -------------------- استدعاء Gemini API --------------------
async function callGemini(prompt) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_API_KEY}`;
  const body = {
    contents: [{ parts: [{ text: prompt }] }]
  };

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gemini API error (${res.status}): ${errText}`);
  }

  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) throw new Error('لم يرجع الـ AI أي نص');
  return text.trim();
}

// إعادة محاولة تلقائية لو حصل تجاوز للحد (429) أو خطأ مؤقت
async function callGeminiWithRetry(prompt, maxRetries = 4) {
  let delay = 3000;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await callGemini(prompt);
    } catch (err) {
      const isRateLimit = err.message.includes('429');
      if (attempt === maxRetries || !isRateLimit) throw err;
      await new Promise(r => setTimeout(r, delay));
      delay *= 2; // exponential backoff
    }
  }
}

// -------------------- تنظيف تلقائي للملفات القديمة --------------------
function cleanupOldFiles() {
  const now = Date.now();
  const maxAgeMs = RESULT_RETENTION_HOURS * 60 * 60 * 1000;

  // شبكة أمان: نمسح أي ملف قديم فضل في المجلدات (حتى لو من رفعة فشلت أو السيرفر عمل restart)
  [UPLOAD_DIR, OUTPUT_DIR].forEach(dir => {
    fs.readdir(dir, (err, files) => {
      if (err) return;
      files.forEach(file => {
        const filePath = path.join(dir, file);
        fs.stat(filePath, (err, stats) => {
          if (err) return;
          if (now - stats.mtimeMs > maxAgeMs) {
            fs.unlink(filePath, () => {});
          }
        });
      });
    });
  });

  // تنظيف الوظائف المنتهية من الذاكرة عشان متكبرش لأد ما فيه حاجة
  Object.keys(jobs).forEach(jobId => {
    const job = jobs[jobId];
    const isFinished = job.status === 'done' || job.status === 'error';
    if (isFinished && job.createdAt && (now - job.createdAt > maxAgeMs)) {
      delete jobs[jobId];
    }
  });
}

setInterval(cleanupOldFiles, CLEANUP_INTERVAL_MS);

// -------------------- رفع الملف --------------------
app.post('/api/upload', requireAuth, heavyActionLimiter, (req, res) => {
  upload.single('file')(req, res, (err) => {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ error: `حجم الملف أكبر من الحد المسموح (${MAX_FILE_SIZE_MB} ميجا)` });
      }
      return res.status(400).json({ error: err.message || 'فشل رفع الملف' });
    }
    handleUpload(req, res);
  });
});

function handleUpload(req, res) {
  try {
    if (!req.file) return res.status(400).json({ error: 'لم يتم إرسال ملف' });

    const workbook = XLSX.readFile(req.file.path);
    const sheetName = workbook.SheetNames[0];
    const sheet = workbook.Sheets[sheetName];
    const rows = XLSX.utils.sheet_to_json(sheet, { defval: '' });

    if (rows.length === 0) {
      fs.unlink(req.file.path, () => {});
      return res.status(400).json({ error: 'الملف فارغ' });
    }

    if (rows.length > MAX_ROWS) {
      fs.unlink(req.file.path, () => {});
      return res.status(400).json({ error: `عدد الصفوف (${rows.length}) أكبر من الحد المسموح (${MAX_ROWS} صف). قسّم الملف لأجزاء أصغر.` });
    }

    const headers = Object.keys(rows[0]);
    const jobId = uuidv4();

    // مش محتاجين الملف الأصلي تاني بعد ما قريناه في الذاكرة
    fs.unlink(req.file.path, () => {});

    jobs[jobId] = {
      status: 'uploaded',
      total: rows.length,
      processed: 0,
      filePath: null,
      sheetName,
      headers,
      rows,
      resultFilePath: null,
      error: null,
      createdAt: Date.now()
    };

    res.json({ jobId, headers, rowCount: rows.length, preview: rows.slice(0, 5) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'فشل قراءة ملف الإكسيل: ' + err.message });
  }
}

const MAX_INSTRUCTION_LENGTH = 1000;

// -------------------- بدء المعالجة بالذكاء الاصطناعي --------------------
// body: { jobId, sourceColumn, targetColumn, instruction }
app.post('/api/process', requireAuth, heavyActionLimiter, async (req, res) => {
  const { jobId, sourceColumn, targetColumn, instruction } = req.body || {};

  if (!jobId || typeof jobId !== 'string') {
    return res.status(400).json({ error: 'jobId مفقود أو غير صحيح' });
  }

  const job = jobs[jobId];
  if (!job) return res.status(404).json({ error: 'الوظيفة غير موجودة أو انتهت صلاحيتها، ارفع الملف تاني' });

  if (job.status === 'processing') {
    return res.status(409).json({ error: 'الوظيفة دي شغالة بالفعل، استنى لحد ما تخلص' });
  }

  if (typeof sourceColumn !== 'string' || typeof targetColumn !== 'string' || typeof instruction !== 'string') {
    return res.status(400).json({ error: 'لازم تحدد العمود المصدر، العمود الهدف، والتعليمات' });
  }

  const trimmedInstruction = instruction.trim();
  if (!sourceColumn.trim() || !targetColumn.trim() || !trimmedInstruction) {
    return res.status(400).json({ error: 'لازم تحدد العمود المصدر، العمود الهدف، والتعليمات' });
  }

  if (trimmedInstruction.length > MAX_INSTRUCTION_LENGTH) {
    return res.status(400).json({ error: `التعليمات طويلة جداً (أقصى حد ${MAX_INSTRUCTION_LENGTH} حرف)` });
  }

  // نتأكد إن الأعمدة المختارة موجودة فعلاً في الملف
  if (!job.headers.includes(sourceColumn)) {
    return res.status(400).json({ error: `العمود المصدر "${sourceColumn}" مش موجود في الملف` });
  }
  if (!job.headers.includes(targetColumn)) {
    return res.status(400).json({ error: `العمود الهدف "${targetColumn}" مش موجود في الملف` });
  }

  if (!GEMINI_API_KEY) {
    return res.status(500).json({ error: 'مفتاح Gemini API غير موجود في السيرفر (.env)' });
  }

  job.status = 'processing';
  job.processed = 0;
  job.error = null;
  res.json({ started: true });

  // المعالجة تشتغل في الخلفية عشان الطلب الأصلي يرجع فوراً، والفرونت إند يتابع التقدم بـ /api/status
  processJobInBackground(job, sourceColumn, targetColumn, trimmedInstruction).catch(err => {
    job.status = 'error';
    job.error = err.message;
  });
});

async function processJobInBackground(job, sourceColumn, targetColumn, instruction) {
  for (let i = 0; i < job.rows.length; i++) {
    const row = job.rows[i];
    const sourceValue = row[sourceColumn] || '';

    const prompt = `أنت خبير سيو (SEO) ومحتوى تسويقي.
التعليمات: ${instruction}

القيمة الأصلية للمنتج (العمود: ${sourceColumn}): "${sourceValue}"

اكتب فقط النتيجة النهائية المطلوبة بدون أي شرح أو مقدمات أو علامات اقتباس.`;

    try {
      const result = await callGeminiWithRetry(prompt);
      row[targetColumn] = result;
    } catch (err) {
      row[targetColumn] = '⚠️ فشل المعالجة: ' + err.message;
    }

    job.processed = i + 1;

    // احترام الحد المجاني للطلبات في الدقيقة
    if (i < job.rows.length - 1) {
      await new Promise(r => setTimeout(r, MIN_DELAY_MS));
    }
  }

  // كتابة النتيجة في ملف إكسيل جديد
  const newSheet = XLSX.utils.json_to_sheet(job.rows);
  const newWorkbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(newWorkbook, newSheet, job.sheetName || 'Sheet1');

  const outFileName = `result-${uuidv4()}.xlsx`;
  const outPath = path.join(OUTPUT_DIR, outFileName);
  XLSX.writeFile(newWorkbook, outPath);

  job.resultFilePath = outPath;
  job.status = 'done';
}

// -------------------- متابعة حالة المعالجة --------------------
app.get('/api/status/:jobId', requireAuth, (req, res) => {
  const job = jobs[req.params.jobId];
  if (!job) return res.status(404).json({ error: 'الوظيفة غير موجودة' });

  res.json({
    status: job.status,
    total: job.total,
    processed: job.processed,
    error: job.error,
    // تقدير الوقت المتبقي بالثواني
    etaSeconds: job.status === 'processing'
      ? Math.max(0, (job.total - job.processed)) * (MIN_DELAY_MS / 1000)
      : 0
  });
});

// -------------------- تحميل الملف النهائي --------------------
app.get('/api/download/:jobId', requireAuth, (req, res) => {
  const job = jobs[req.params.jobId];
  if (!job || job.status !== 'done' || !job.resultFilePath) {
    return res.status(400).json({ error: `الملف لسه مش جاهز أو انتهت صلاحيته (بيتم الاحتفاظ بالملفات ${RESULT_RETENTION_HOURS} ساعة بس)` });
  }
  if (!fs.existsSync(job.resultFilePath)) {
    return res.status(400).json({ error: `الملف اتمسح لأنه تعدّى مدة الاحتفاظ (${RESULT_RETENTION_HOURS} ساعة)، لازم تعيد المعالجة` });
  }
  res.download(job.resultFilePath, 'نتيجة-المعالجة.xlsx');
});

// صفحة الدخول متاحة من غير حماية
app.get('/login.html', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'login.html'));
});

// أي طلب تاني (الصفحة الرئيسية + الملفات الثابتة) لازم يعدي على requireAuth
app.use(requireAuth);
app.use(express.static(path.join(__dirname, '..', 'public'), { index: 'index.html' }));

app.listen(PORT, () => {
  console.log(`السيرفر شغال على المنفذ ${PORT}`);
  if (!GEMINI_API_KEY) {
    console.warn('⚠️  تحذير: GEMINI_API_KEY مش موجود في ملف .env');
  }
  if (!APP_PASSWORD) {
    console.warn('⚠️  تحذير: APP_PASSWORD مش موجود في .env — الموقع هيفضل مفتوح لأي حد بدون تسجيل دخول!');
  }
});
