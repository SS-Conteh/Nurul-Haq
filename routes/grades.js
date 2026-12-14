const express = require("express");
const Grade = require("../models/Grade");
const User = require("../models/User");
const Settings = require("../models/Settings");
const { getStudentGradeAccess } = require("../utils/gradeAccess");
const { protect, authorize } = require("../middleware/auth");
const { yearFilter, currentTermString } = require("../utils/academicYear");
const { sectionScope, scopedClassIds, levelAllowed, studentInScope } = require("../utils/accessScope");
const SchoolClass = require("../models/SchoolClass");
const { sameSubject, canonicalSubject, subjectVariants } = require("../utils/subjects");

const router = express.Router();

// Grading is locked to the current term for a teacher's first-time
// submission — see the POST / handler below. Kept as a local alias so the
// rest of this file's comments/call sites don't need to change.
const expectedCurrentTermString = currentTermString;

// GET /api/grades?studentId=&classId=&term=&subject=&ay=
router.get("/", protect, async (req, res) => {
  const settings = await Settings.findOne();
  const filter = { ...yearFilter(settings?.academicYear, req.query.ay) };
  if (req.query.studentId) filter.student = req.query.studentId;
  if (req.query.term) filter.term = req.query.term;
  if (req.query.subject) filter.subject = { $in: await subjectVariants(Grade, req.query.subject) };

  // Students may only see their own grades. Fee-based grade access is
  // enforced BEFORE querying grades so a locked student receives no grade
  // data at all — not even enough data to calculate an average.
  if (req.user.role === "student") {
    const access = await getStudentGradeAccess(req.user._id, req.query.term || "");
    if (!access.allowed) {
      return res.status(403).json({
        message: access.message,
        code: "GRADE_ACCESS_LOCKED",
        gradeAccess: access,
      });
    }
    filter.student = req.user._id;

    // A partially-paid student must never receive an all-terms response
    // containing Term 3 (or any other future/unauthorized term). When no
    // explicit term was requested, keep the query limited to Terms 1–2.
    if (access.access === "partial_terms_1_2" && !req.query.term) {
      const yearPart = String(settings?.academicYear || "").split("/")[1] || "";
      filter.term = {
        $in: [
          `Term 1 · ${yearPart}`,
          `Term 2 · ${yearPart}`,
        ],
      };
    }
  }

  if (req.query.studentId && req.user.role !== "student" && req.user.role !== "teacher" && sectionScope(req.user) !== "all") {
    if (!(await studentInScope(req.user, req.query.studentId))) return res.json({ grades: [] });
  }

  if (req.query.classId && !req.query.studentId) {
    // Match grades actually recorded while the student was in this class
    // — NOT students currently in this class. A promoted student's old
    // grades stay attached to the class they earned them in.
    filter.classId = req.query.classId;
  }

  // Section isolation applies to every admin/oversight grade query. Grades
  // are permanently tied to the class in which they were earned, so this
  // also protects historical grades after a student is promoted.
  const scope = sectionScope(req.user);
  if (scope !== "all" && req.user.role !== "student" && req.user.role !== "teacher") {
    const classIds = await scopedClassIds(req.user);
    if (filter.classId) {
      const allowed = new Set(classIds.map(String));
      const requested = String(filter.classId);
      filter.classId = allowed.has(requested) ? filter.classId : { $in: [] };
    } else {
      filter.classId = { $in: classIds };
    }
  }

  // A teacher may only see: grades in their own subject (for any class they
  // teach), or — if they're a Class Master — grades for any subject but only
  // for the students in their own class.
  if (req.user.role === "teacher") {
    const ownSubjects = await subjectVariants(Grade, req.user.subjects || []);
    const ownClassIds = [...new Set([
      ...(req.user.classesTaught || []),
      ...(req.user.classMasterOf || []),
      ...(req.user.classTeacherOf ? [req.user.classTeacherOf] : []),
    ].map(String))];
    const scopeOr = [];
    if (ownSubjects.length) scopeOr.push({ subject: { $in: ownSubjects }, classId: { $in: ownClassIds } });
    if (ownClassIds.length) scopeOr.push({ classId: { $in: ownClassIds } });
    if (!scopeOr.length) return res.json({ grades: [] });

    const grades = await Grade.find({ $and: [filter, { $or: scopeOr }] })
      .populate({ path: "student", select: "name initials color classId avatarUrl", populate: { path: "classId", select: "name" } })
      .populate("teacher", "name")
      .populate("classId", "name level")
      .lean();
    return res.json({ grades });
  }

  const grades = await Grade.find(filter)
    .populate({ path: "student", select: "name initials color classId avatarUrl", populate: { path: "classId", select: "name" } })
    .populate("teacher", "name")
    .populate("classId", "name level")
    .lean();
  res.json({ grades });
});


// POST /api/grades/bulk — submit one class/subject/term grade sheet.
// Validate the entire sheet before writing anything so a bad row cannot
// leave a partially saved class set.
router.post(
  "/bulk",
  protect,
  authorize("teacher", "juniorAdmin", "admin"),
  async (req, res) => {
    try {
      const { classId, term, entries } = req.body || {};
      if (!classId || !req.body?.subject || !term || !Array.isArray(entries) || !entries.length) {
        return res.status(400).json({ message: "Class, subject, term and at least one student grade are required." });
      }
      if (entries.length > 500) {
        return res.status(400).json({ message: "A grade sheet cannot contain more than 500 students." });
      }

      // Always store the grade under the CLASS's own spelling of the subject
      // (e.g. "Al-Hurof"), whatever spelling the teacher's profile uses
      // ("AL-Hurof"), so admin pages and report cards find it.
      const bulkClass = await SchoolClass.findById(classId).select("subjects").lean();
      const subject = canonicalSubject(bulkClass?.subjects, req.body.subject);
      const section = sectionScope(req.user);
      const studentIds = entries.map((row) => String(row.student || ""));
      if (studentIds.some((id) => !/^[a-f\d]{24}$/i.test(id))) {
        return res.status(400).json({ message: "One or more rows have an invalid student." });
      }
      if (new Set(studentIds).size !== studentIds.length) {
        return res.status(400).json({ message: "A student appears more than once in this grade sheet." });
      }

      const students = await User.find({ _id: { $in: studentIds }, role: "student" }).select("_id classId").lean();
      const byId = new Map(students.map((student) => [String(student._id), student]));
      if (students.length !== studentIds.length) {
        return res.status(400).json({ message: "One or more students could not be found." });
      }

      const allowedClassIds = new Set([
        ...(req.user.classesTaught || []),
        ...(req.user.classMasterOf || []),
        ...(req.user.classTeacherOf ? [req.user.classTeacherOf] : []),
      ].map(String));

      for (let i = 0; i < entries.length; i++) {
        const row = entries[i];
        const student = byId.get(String(row.student));
        if (!student || String(student.classId || "") !== String(classId)) {
          return res.status(400).json({ message: `Row ${i + 1}: this student is no longer in the selected class.` });
        }
        if (req.user.role === "teacher") {
          if (!allowedClassIds.has(String(student.classId))) {
            return res.status(403).json({ message: "You can only submit grades for classes assigned to you." });
          }
          const isClassMaster = (req.user.classMasterOf || []).some((id) => String(id) === String(student.classId));
          if (!isClassMaster && req.user.subjects?.length && !req.user.subjects.some((s) => sameSubject(s, subject))) {
            return res.status(403).json({ message: "You can only submit grades for your own subject(s) unless you are the Class Master of that class." });
          }
        } else if (section !== "all" && !(await studentInScope(req.user, row.student))) {
          return res.status(403).json({ message: `Row ${i + 1}: this student is outside your school section.` });
        }

        const test = Number(row.test);
        const examScore = Number(row.examScore);
        if (!Number.isFinite(test) || test < 0 || test > 100 || !Number.isFinite(examScore) || examScore < 0 || examScore > 100) {
          return res.status(400).json({ message: `Row ${i + 1}: Test and Exam scores must be between 0 and 100.` });
        }
      }

      if (req.user.role === "teacher") {
        const settingsForTerm = await Settings.findOne();
        const expectedTerm = expectedCurrentTermString(settingsForTerm);
        if (!expectedTerm) {
          return res.status(400).json({ message: "The current term hasn't been set yet — ask an Admin to set it in Settings before grading." });
        }
        if (term !== expectedTerm) {
          return res.status(400).json({ message: `Grades can only be submitted for the current term (${expectedTerm}).` });
        }
      }

      const existing = await Grade.find({
        student: { $in: studentIds },
        subject: { $in: await subjectVariants(Grade, subject) },
        term,
      }).select("student").lean();
      if (existing.length) {
        const alreadyGraded = new Set(existing.map((g) => String(g.student)));
        const names = entries.filter((row) => alreadyGraded.has(String(row.student))).length;
        return res.status(409).json({
          message: `${names} student(s) already have a grade for ${subject} in ${term}. Existing teacher submissions are locked; ask an admin to correct them.`,
          existingStudentIds: [...alreadyGraded],
        });
      }

      const settings = await Settings.findOne();
      const documents = entries.map((row) => ({
        student: row.student,
        classId,
        subject,
        term,
        test: Number(row.test),
        examScore: Number(row.examScore),
        total: Math.round(((Number(row.test) + Number(row.examScore)) / 2) * 10) / 10,
        grade: (() => {
          const total = Math.round(((Number(row.test) + Number(row.examScore)) / 2) * 10) / 10;
          return total >= 80 ? "A" : total >= 70 ? "B" : total >= 60 ? "C" : total >= 50 ? "D" : "F";
        })(),
        remark: String(row.remark || "").trim(),
        teacher: req.user._id,
        academicYear: settings?.academicYear || "",
      }));
      const created = await Grade.insertMany(documents, { ordered: true });
      return res.status(201).json({ message: `${created.length} grades submitted successfully.`, count: created.length });
    } catch (err) {
      return res.status(400).json({ message: err.message || "Could not submit the grade sheet." });
    }
  },
);

// POST /api/grades - teacher submits a grade; admin/juniorAdmin can submit
// or correct one directly. The Principal can view grades but never
// edits/submits one.
router.post(
  "/",
  protect,
  authorize("teacher", "juniorAdmin", "admin"),
  async (req, res) => {
    try {
      const { student, term, test, examScore, remark, position } = req.body;
      const section = sectionScope(req.user);
      const scopedStudent = await User.findById(student).select("classId");
      if (!scopedStudent) return res.status(404).json({ message: "Student not found" });
      // Store under the class's own spelling of the subject (see bulk route).
      const singleClass = scopedStudent.classId ? await SchoolClass.findById(scopedStudent.classId).select("subjects").lean() : null;
      const subject = canonicalSubject(singleClass?.subjects, req.body.subject);
      // Administrative section isolation applies to admin accounts. Teachers
      // are scoped separately below by their explicitly assigned classes;
      // sectionScope(teacher) is intentionally "none", so applying the admin
      // check here would reject every teacher before class authorization runs.
      if (req.user.role !== "teacher" && section !== "all" && !(await studentInScope(req.user, student))) {
        return res.status(403).json({ message: "This student is outside your school section" });
      }
      let studentDocForAuthorization = null;
      if (req.user.role === "teacher") {
        studentDocForAuthorization = await User.findById(student).select("classId");
        const allowedClassIds = new Set([
          ...(req.user.classesTaught || []),
          ...(req.user.classMasterOf || []),
          ...(req.user.classTeacherOf ? [req.user.classTeacherOf] : []),
        ].map(String));
        if (!studentDocForAuthorization?.classId || !allowedClassIds.has(String(studentDocForAuthorization.classId))) {
          return res.status(403).json({ message: "You can only submit grades for classes assigned to you." });
        }
        const masterIds = new Set((req.user.classMasterOf || []).map(String));
        if (!masterIds.has(String(studentDocForAuthorization.classId)) && req.user.subjects?.length && !req.user.subjects.some((s) => sameSubject(s, subject))) {
          return res.status(403).json({ message: "You can only submit grades for your own subject(s) unless you are the Class Master of that class." });
        }
      }
      // A teacher may only ever grade the term the school is CURRENTLY on —
      // never a term of their own choosing. This is what makes the term set
      // in Settings actually govern the whole system: an Admin/Junior Admin
      // may still backfill/correct a past term's grade, but a teacher's
      // first-time submission is always pinned to Settings.currentTerm.
      if (req.user.role === "teacher") {
        const settingsForTerm = await Settings.findOne();
        const expectedTerm = expectedCurrentTermString(settingsForTerm);
        if (!expectedTerm) {
          return res.status(400).json({
            message: "The current term hasn't been set yet — ask an Admin to set it in Settings before grades can be entered.",
          });
        }
        if (term !== expectedTerm) {
          return res.status(400).json({
            message: `Grades can only be submitted for the current term (${expectedTerm}).`,
          });
        }
      }
      let grade = await Grade.findOne({ student, subject: { $in: await subjectVariants(Grade, subject) }, term });
      if (grade) {
        // Once a teacher has entered a grade, it's locked from their side —
        // only an Admin (General or Junior School) can go back and correct
        // it; the Principal can never edit a grade, only view it. This keeps
        // a grade tamper-proof from the entering teacher after the fact.
        if (req.user.role === "teacher") {
          return res.status(403).json({
            message:
              "This grade has already been submitted and can no longer be edited. Contact an admin if it needs to be corrected.",
          });
        }
        Object.assign(grade, {
          test,
          examScore,
          remark,
          position,
          teacher: grade.teacher || req.user._id,
        });
        await grade.save();
      } else {
        const settings = await Settings.findOne();
        const studentDoc = await User.findById(student).select("classId");
        grade = await Grade.create({
          student,
          // Snapshot the class the student is in RIGHT NOW — this is what
          // permanently ties the grade to that class, even if the student
          // is promoted to a different one later.
          classId: studentDoc?.classId || null,
          subject,
          term,
          test,
          examScore,
          remark,
          position,
          teacher: req.user._id,
          academicYear: settings?.academicYear || "",
        });
      }
      res.status(201).json({ grade });
    } catch (err) {
      res.status(400).json({ message: err.message });
    }
  },
);

// PUT /api/grades/:id - admin / juniorAdmin only. The Principal can view
// grades but never edits one.
router.put(
  "/:id",
  protect,
  authorize("admin", "juniorAdmin"),
  async (req, res) => {
    // Admin-only: this is the "edit an existing grade" path. Teachers use
    // POST / to submit a grade for the first time, but can never come back
    // through here — only an Admin (General or Junior School) can amend a
    // grade once it's been entered. The Principal is view-only for grades.
    const grade = await Grade.findById(req.params.id);
    if (!grade) return res.status(404).json({ message: "Grade not found" });
    if (sectionScope(req.user) !== "all") {
      const allowed = await scopedClassIds(req.user);
      if (!grade.classId || !allowed.some((id) => String(id) === String(grade.classId))) return res.status(403).json({ message: "This grade is outside your school section" });
    }
    Object.assign(grade, req.body);
    await grade.save();
    res.json({ grade });
  },
);

// DELETE /api/grades/:id - admin / juniorAdmin only. The Principal can view
// grades but never removes one.
router.delete(
  "/:id",
  protect,
  authorize("admin", "juniorAdmin"),
  async (req, res) => {
    const grade = await Grade.findById(req.params.id);
    if (!grade) return res.status(404).json({ message: "Grade not found" });
    if (sectionScope(req.user) !== "all") {
      const allowed = await scopedClassIds(req.user);
      if (!grade.classId || !allowed.some((id) => String(id) === String(grade.classId))) return res.status(403).json({ message: "This grade is outside your school section" });
    }
    await grade.deleteOne();
    res.json({ message: "Grade removed" });
  },
);

module.exports = router;
