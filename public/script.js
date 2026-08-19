const dropzone = document.getElementById('dropzone');
const fileInput = document.getElementById('fileInput');
const fileChip = document.getElementById('fileChip');
const fileName = document.getElementById('fileName');
const rowCountEl = document.getElementById('rowCount');

const stationConfig = document.getElementById('station-config');
const sourceColumn = document.getElementById('sourceColumn');
const targetColumn = document.getElementById('targetColumn');
const instruction = document.getElementById('instruction');
const startBtn = document.getElementById('startBtn');
const etaNote = document.getElementById('etaNote');

const stationBelt = document.getElementById('station-belt');
const beltFill = document.getElementById('beltFill');
const progressCount = document.getElementById('progressCount');
const progressPct = document.getElementById('progressPct');
const beltStatus = document.getElementById('beltStatus');

const stationDone = document.getElementById('station-done');
const downloadBtn = document.getElementById('downloadBtn');

const errorBox = document.getElementById('errorBox');

let currentJobId = null;
let currentRowCount = 0;

function toArabicDigits(n) {
  return String(n).replace(/[0-9]/g, d => '٠١٢٣٤٥٦٧٨٩'[d]);
}

function showError(msg) {
  errorBox.hidden = false;
  errorBox.textContent = msg;
}

function clearError() {
  errorBox.hidden = true;
  errorBox.textContent = '';
}

// ---------- Drag & drop ----------
['dragenter', 'dragover'].forEach(evt =>
  dropzone.addEventListener(evt, e => { e.preventDefault(); dropzone.classList.add('drag-over'); })
);
['dragleave', 'drop'].forEach(evt =>
  dropzone.addEventListener(evt, e => { e.preventDefault(); dropzone.classList.remove('drag-over'); })
);
dropzone.addEventListener('drop', e => {
  const file = e.dataTransfer.files[0];
  if (file) handleFile(file);
});
fileInput.addEventListener('change', () => {
  if (fileInput.files[0]) handleFile(fileInput.files[0]);
});

async function handleFile(file) {
  clearError();
  const formData = new FormData();
  formData.append('file', file);

  try {
    const res = await fetch('/api/upload', { method: 'POST', body: formData });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'فشل رفع الملف');

    currentJobId = data.jobId;
    currentRowCount = data.rowCount;

    fileName.textContent = file.name;
    rowCountEl.textContent = `${toArabicDigits(data.rowCount)} صف`;
    fileChip.hidden = false;

    populateColumns(data.headers);
    stationConfig.hidden = false;
    stationConfig.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    showError(err.message);
  }
}

function populateColumns(headers) {
  sourceColumn.innerHTML = '';
  targetColumn.innerHTML = '';
  headers.forEach(h => {
    sourceColumn.appendChild(new Option(h, h));
    targetColumn.appendChild(new Option(h, h));
  });
}

// ---------- بدء المعالجة ----------
startBtn.addEventListener('click', async () => {
  clearError();
  if (!instruction.value.trim()) {
    showError('اكتب تعليمات للذكاء الاصطناعي الأول');
    return;
  }

  startBtn.disabled = true;
  const estSeconds = currentRowCount * 4.2;
  etaNote.textContent = `الوقت المتوقع تقريباً: ${toArabicDigits(Math.ceil(estSeconds / 60))} دقيقة (بسبب حدود الـ API المجاني)`;

  try {
    const res = await fetch('/api/process', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jobId: currentJobId,
        sourceColumn: sourceColumn.value,
        targetColumn: targetColumn.value,
        instruction: instruction.value.trim()
      })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'فشل بدء المعالجة');

    stationBelt.hidden = false;
    stationBelt.scrollIntoView({ behavior: 'smooth', block: 'start' });
    pollStatus();
  } catch (err) {
    showError(err.message);
    startBtn.disabled = false;
  }
});

// ---------- متابعة التقدم ----------
async function pollStatus() {
  try {
    const res = await fetch(`/api/status/${currentJobId}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'خطأ في متابعة الحالة');

    const pct = data.total ? Math.round((data.processed / data.total) * 100) : 0;
    beltFill.style.width = pct + '%';
    progressCount.textContent = `${toArabicDigits(data.processed)} / ${toArabicDigits(data.total)}`;
    progressPct.textContent = `٪${toArabicDigits(pct)}`;

    if (data.status === 'error') {
      showError('حصل خطأ أثناء المعالجة: ' + data.error);
      startBtn.disabled = false;
      return;
    }

    if (data.status === 'done') {
      beltStatus.textContent = 'تمام، خلصنا كل الصفوف';
      downloadBtn.href = `/api/download/${currentJobId}`;
      stationDone.hidden = false;
      stationDone.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }

    if (data.etaSeconds) {
      const mins = Math.ceil(data.etaSeconds / 60);
      beltStatus.textContent = `متبقي تقريباً ${toArabicDigits(mins)} دقيقة…`;
    }

    setTimeout(pollStatus, 2500);
  } catch (err) {
    showError(err.message);
    startBtn.disabled = false;
  }
}

// ---------- تسجيل الخروج ----------
const logoutBtn = document.getElementById('logoutBtn');

(async function checkAuthStatus() {
  try {
    const res = await fetch('/api/auth-status');
    const data = await res.json();
    if (data.passwordRequired) {
      logoutBtn.hidden = false;
    }
  } catch (err) {
    // تجاهل الخطأ هنا، مش حرج لعرض زرار الخروج
  }
})();

logoutBtn.addEventListener('click', async () => {
  try {
    await fetch('/api/logout', { method: 'POST' });
  } finally {
    window.location.href = '/login.html';
  }
});
