const express = require('express');
const multer  = require('multer');
const pdfParse = require('pdf-parse');

const router = express.Router();

// 5 MB max upload size — store in memory
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
});

// ── helpers ──────────────────────────────────────────────────────────────────

function extractTextFromPlain(buffer) {
  return buffer.toString('utf-8').trim();
}

async function extractTextFromPdf(buffer) {
  const data = await pdfParse(buffer);
  return (data.text || '').trim();
}

async function extractTextFromDocx(buffer) {
  let mammoth;
  try {
    mammoth = require('mammoth');
  } catch (_e) {
    throw new Error('DOCX extraction is unavailable on this server (missing dependency: mammoth)');
  }

  try {
    const result  = await mammoth.extractRawText({ buffer });
    return (result.value || '').trim();
  } catch (e) {
    throw new Error(`DOCX extraction failed: ${e.message}`);
  }
}

// ── POST /resume/extract-text ─────────────────────────────────────────────────
router.post('/extract-text', upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) {
      return res.status(400).json({ detail: 'No file uploaded' });
    }

    const filename = (req.file.originalname || '').toLowerCase();
    const ct       = (req.file.mimetype     || '').toLowerCase();

    const isPdf  = ct.includes('pdf') || filename.endsWith('.pdf');
    const isDocx = ct.includes('wordprocessingml') || filename.endsWith('.docx');
    const isTxt  = ct.includes('text/plain') || filename.endsWith('.txt');

    if (!isPdf && !isDocx && !isTxt) {
      return res.status(400).json({ detail: 'Only PDF, DOCX, and TXT files are supported (.doc is not supported)' });
    }

    let text = '';
    if (isPdf)       text = await extractTextFromPdf(req.file.buffer);
    else if (isDocx) text = await extractTextFromDocx(req.file.buffer);
    else             text = extractTextFromPlain(req.file.buffer);

    if (!text.trim()) {
      return res.status(422).json({ detail: 'Could not extract readable text from the uploaded file' });
    }

    return res.json({ filename: req.file.originalname, extracted_text: text });
  } catch (err) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ detail: 'File size exceeds 5MB limit' });
    }
    next(err);
  }
});

module.exports = router;
