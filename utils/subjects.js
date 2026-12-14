// ─────────────────────────────────────────────────────────────────────────
// Subject-name matching.
//
// The same subject can be typed several ways across the system — e.g. a
// teacher's profile says "AL-Hurof" while the class's subject list says
// "Al-Hurof", or "CPA" vs "C P A". Grades used to be stored and looked up
// with an EXACT string match, so a grade saved under one spelling was
// invisible to anything using the other (admin pages, report cards,
// promotion). These helpers make every comparison ignore case, spaces and
// punctuation, and make sure new grades are stored under the class's own
// spelling of the subject.
// ─────────────────────────────────────────────────────────────────────────

// "AL-Hurof" -> "alhurof", "C P A" -> "cpa". Letters (any script) and
// digits only, lower-cased.
function subjectKey(name) {
  return String(name ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
}

function sameSubject(a, b) {
  const ka = subjectKey(a);
  return ka !== "" && ka === subjectKey(b);
}

// The class's own spelling of a subject (e.g. "Al-Hurof"); falls back to the
// trimmed name when the class has no matching subject.
function canonicalSubject(classSubjects, name) {
  const key = subjectKey(name);
  const hit = (classSubjects || []).find((s) => subjectKey(s) === key);
  return hit || String(name ?? "").trim();
}

// Every spelling of the given subject name(s) that actually exists on saved
// grades (plus the names themselves) — for use in `{ subject: { $in: [...] } }`
// queries so older grades saved under another spelling are still found.
async function subjectVariants(Grade, names) {
  const wanted = new Set((Array.isArray(names) ? names : [names]).map(subjectKey).filter(Boolean));
  const out = new Set((Array.isArray(names) ? names : [names]).filter(Boolean));
  if (!wanted.size) return [...out];
  const stored = await Grade.distinct("subject");
  stored.forEach((s) => { if (wanted.has(subjectKey(s))) out.add(s); });
  return [...out];
}

// One-time (idempotent) clean-up: rewrite grades saved under a different
// spelling of a subject to the class's own spelling, so admin pages, report
// cards, promotion and analytics all see them. Safe to run on every start.
async function normalizeGradeSubjects(Grade, SchoolClass) {
  let fixed = 0;
  const classes = await SchoolClass.find({}).select("subjects").lean();
  for (const c of classes) {
    const canon = (c.subjects || []).filter(Boolean);
    if (!canon.length) continue;
    const stored = await Grade.distinct("subject", { classId: c._id });
    for (const spelling of stored) {
      const target = canonicalSubject(canon, spelling);
      if (target && target !== spelling && canon.includes(target)) {
        const r = await Grade.updateMany({ classId: c._id, subject: spelling }, { $set: { subject: target } });
        fixed += r.modifiedCount || 0;
      }
    }
  }
  return fixed;
}

module.exports = { subjectKey, sameSubject, canonicalSubject, subjectVariants, normalizeGradeSubjects };
