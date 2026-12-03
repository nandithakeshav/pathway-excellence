import React, { useState, useEffect, useRef, useMemo, useCallback } from "react";
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, BarChart, Bar, Cell } from "recharts";
import * as XLSX from "xlsx";
import { auth } from "./firebase.js";
import { EmailAuthProvider, reauthenticateWithCredential, sendPasswordResetEmail, signInWithEmailAndPassword, signOut as firebaseSignOut, updatePassword } from "firebase/auth";

/* =========================================================================
   PATHWAY EXCELLENCE — Teacher Performance Evaluation & Analytics System
   The configured backend mode uses shared MySQL-backed server state and
   server-owned sessions. Legacy browser storage remains only for migration.
   ========================================================================= */

const STORAGE_KEY = "pathway_excellence_v1";
const BACKEND_MODE = import.meta.env.VITE_USE_BACKEND === "true";
const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || "/api";
let stateETag = null;

async function backendRequest(path, options = {}) {
  const requestOptions = {
    credentials: "same-origin",
    ...options,
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
  };
  if (path === "/state") {
    requestOptions.cache = "no-store";
    if (String(requestOptions.method || "GET").toUpperCase() === "PUT" && stateETag) {
      requestOptions.headers["If-Match"] = stateETag;
    }
  }
  const response = await fetch(`${API_BASE_URL}${path}`, requestOptions);
  let payload = {};
  try { payload = await response.json(); } catch { /* non-JSON response */ }
  if (path === "/state" && response.ok) stateETag = response.headers.get("ETag") || stateETag;
  if (!response.ok || payload.success === false) {
    const error = new Error(payload.message || "The server could not complete that request.");
    error.code = payload.code || "REQUEST_FAILED";
    error.status = response.status;
    throw error;
  }
  return payload;
}

const ATTENDANCE_STATUSES = [
  { code: "present", label: "Present", emoji: "🟢", points: 1.0, color: "#8B9B7B" },
  { code: "late_in", label: "Late Check-In", emoji: "🟡", points: 0.9, color: "#D6B25E" },
  { code: "early_out", label: "Early Check-Out", emoji: "🟠", points: 0.9, color: "#CC9152" },
  { code: "late_early", label: "Late In + Early Out", emoji: "🟣", points: 0.8, color: "#B7A8C9" },
  { code: "approved_leave", label: "Approved Leave", emoji: "🔵", points: 1.0, color: "#8FAEC7" },
  { code: "informed_leave", label: "Informed / Non-Allotted Leave", emoji: "🟤", points: 0.7, color: "#A9866B" },
  { code: "unapproved_leave", label: "Unapproved Leave", emoji: "🔴", points: -0.2, color: "#B5573F" },
];
const ATT_MAP = Object.fromEntries(ATTENDANCE_STATUSES.map(s => [s.code, s]));

const DEFAULT_ASSESSMENT_CRITERIA = {
  academic: ["Tests conducted", "Assignments evaluated", "Corrections completed", "Marks submitted on time", "Records updated"],
  activity: ["Sessions conducted as scheduled", "Materials & equipment prepared", "Student participation tracked", "Records updated"],
};
const DEFAULT_DISCIPLINE_CRITERIA = ["Classroom Discipline", "Classroom Management", "Student Engagement", "Handling Disruptions", "Classroom Neatness"];

// 0 is never a saveable rating (the rating dots only go 1-5, and the
// Initiative form requires a real softboard/participation value before it
// can be submitted) — it only ever appears as the slider/draft's initial,
// not-yet-rated state before the Coordinator picks a value. Giving it its
// own label here (rather than leaving RATING_LABELS[0] undefined) stops
// every render site that does `{value}/5 · {RATING_LABELS[value]}` from
// showing a dangling "0/5 · undefined", while staying clearly distinct
// from any real 1-5 rating, including a legitimately low one.
const RATING_LABELS = { 0: "Not Rated", 1: "Very Low", 2: "Low", 3: "Satisfactory", 4: "Good", 5: "Excellent" };

function uid(p = "id") { return p + "_" + Math.random().toString(36).slice(2, 10); }
// Uses the browser's LOCAL date (not UTC) so users in timezones ahead of UTC
// (e.g. IST, UTC+5:30) don't get the previous day's date recorded during
// early-morning hours. Storage format (YYYY-MM-DD) is unchanged.
function todayISO() {
  const d = new Date();
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

/* ---------------------------- audit log ------------------------------------
   Appends one entry to d.auditLog. Always called from inside a mutate(d => ...)
   callback so the log write is part of the same atomic update as the actual
   data change it's recording. Read-only from the UI's perspective — nothing
   in the app ever edits or removes an existing log entry. */
function logAction(d, { actorName, actorRole, action, previousValue, newValue }) {
  if (!Array.isArray(d.auditLog)) d.auditLog = [];
  const now = new Date();
  d.auditLog.unshift({
    id: uid("log"),
    actorName,
    actorRole,
    action,
    previousValue: previousValue === undefined || previousValue === "" ? null : previousValue,
    newValue: newValue === undefined || newValue === "" ? null : newValue,
    date: todayISO(),
    time: now.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: true }),
  });
}
function currentMonthKey() { const d = new Date(); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0"); }
// True only for a genuine "YYYY-MM" month key with a real month 01-12.
// Guards month arithmetic/navigation against a cleared or partially-typed
// <input type="month"> value (which fires onChange with "" or an
// incomplete string), so a blank/invalid month never reaches shiftMonth,
// monthLabel, or any page/calculation that keys off the selected month.
function isValidMonthKey(mk) {
  if (typeof mk !== "string" || !/^\d{4}-\d{2}$/.test(mk)) return false;
  const m = Number(mk.slice(5, 7));
  return m >= 1 && m <= 12;
}
function monthLabel(mk) { if (!isValidMonthKey(mk)) return ""; const [y, m] = mk.split("-").map(Number); return new Date(y, m - 1, 1).toLocaleString("en-US", { month: "long", year: "numeric" }); }
function shiftMonth(mk, delta) { if (!isValidMonthKey(mk)) return mk; const [y, m] = mk.split("-").map(Number); const d = new Date(y, m - 1 + delta, 1); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0"); }
function clamp(n, lo, hi) { return Math.max(lo, Math.min(hi, n)); }
function round1(n) { return Math.round(n * 10) / 10; }
function daysInMonth(mk) { const [y, m] = mk.split("-").map(Number); return new Date(y, m, 0).getDate(); }
// Calendar display helpers: Monday-first weekday headings, and how many empty
// cells precede day 1 so each date sits under its true weekday.
const CAL_WEEKDAYS = ["MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN"];
function monthStartOffset(mk) { const [y, m] = mk.split("-").map(Number); return (new Date(y, m - 1, 1).getDay() + 6) % 7; }
function CalendarHeadCells({ mk }) {
  return <>
    {CAL_WEEKDAYS.map(d => <div key={d} className="cal-weekday">{d}</div>)}
    {Array.from({ length: monthStartOffset(mk) }, (_, i) => <div key={"pad" + i} className="cal-pad" aria-hidden="true" />)}
  </>;
}
// Display-only helper: converts stored ISO "YYYY-MM-DD" date strings to
// "DD-MM-YYYY" for on-screen display. All underlying stored values, object
// keys, comparisons, and native <input type="date"> values throughout the
// app remain in ISO format — this never touches any date logic.
function formatDateDisplay(iso) {
  if (!iso) return iso;
  const parts = iso.split("-");
  if (parts.length !== 3) return iso;
  const [y, m, d] = parts;
  return `${d}-${m}-${y}`;
}

/* ----------------------- teacher lifecycle (join / delete) ----------------------
   A teacher can be soft-deleted (archived) when they leave. Deletion never
   erases historical data. Historical reports retain the months they were
   active in, while current dashboards, entry pages, and competitions exclude them. */
function monthBounds(mk) {
  return { start: mk + "-01", end: mk + "-" + String(daysInMonth(mk)).padStart(2, "0") };
}
// Was this teacher active at any point during month `mk`? The deletion month
// remains available to historical reports only if they were active after its
// first day; later months exclude them.
function effectiveInactiveFrom(teacher) {
  return teacher?.inactiveFrom || (teacher?.active === false ? "1970-01-01" : null);
}
function isTeacherActiveInMonth(t, mk) {
  const { start, end } = monthBounds(mk);
  const joined = t.joinedDate || "1970-01-01";
  if (joined > end) return false;
  if (t.deleted && (t.deletedDate || todayISO()) <= start) return false;
  const inactiveFrom = effectiveInactiveFrom(t);
  if (inactiveFrom && inactiveFrom <= start) return false;
  return true;
}
// Historical reports use this roster so saved data remains visible in valid
// months, including the month in which a teacher was deleted.
function teachersForMonth(teachers, mk) {
  return (teachers || []).filter(t => isTeacherActiveInMonth(t, mk));
}
// Current dashboard totals should not count archived teachers. Past-month
// dashboards continue to use teachersForMonth for historical reporting.
function teachersForDashboardMonth(teachers, mk) {
  const monthTeachers = teachersForMonth(teachers, mk);
  return mk === currentMonthKey() ? monthTeachers.filter(t => !t.deleted) : monthTeachers;
}
// Entry pages never offer an archived teacher, even for historical months.
function teachersForEntryMonth(teachers, mk) {
  return teachersForMonth(teachers, mk).filter(t => !t.deleted);
}
// "Right now" active state — distinct from isTeacherActiveInMonth's
// historical month-window logic above. A teacher deactivated today still
// correctly appears in THIS month's reports/entry tables for the rest of
// the month (isTeacherActiveInMonth), but a live "how many teachers are
// active right now" headcount, or a brand-new record's teacher picker,
// must drop them immediately rather than waiting for next month.
function isTeacherActiveToday(t) {
  const today = todayISO();
  if (t.deleted) return false;
  const inactiveFrom = effectiveInactiveFrom(t);
  if (inactiveFrom && inactiveFrom <= today) return false;
  return true;
}
function teacherDateEligibilityError(teacher, dateStr) {
  if (!teacher) return "No teacher is selected.";
  const joined = teacher.joinedDate || "1970-01-01";
  if (dateStr < joined) return "This date is before the teacher's joined date.";
  if (teacher.deleted && dateStr >= (teacher.deletedDate || todayISO())) return "This date is on or after the teacher's removal date.";
  const inactiveFrom = effectiveInactiveFrom(teacher);
  if (inactiveFrom && dateStr >= inactiveFrom) return "This date is on or after the teacher's deactivation date.";
  return "";
}
function teacherEntryDateEligibilityError(teacher, dateStr) {
  if (teacher?.deleted) return "This teacher has been deleted and cannot receive new entries.";
  if (inRecordedInactiveGap(teacher, dateStr)) return "This date falls within the teacher's inactive period.";
  return teacherDateEligibilityError(teacher, dateStr);
}
function teacherEntryDateBoundsForMonth(mk, teacher) {
  const { start, end } = monthBounds(mk);
  const min = teacher?.joinedDate && teacher.joinedDate > start ? teacher.joinedDate : start;
  let max = mk > currentMonthKey() ? end : (end < todayISO() ? end : todayISO());
  const cutoffs = [
    teacher?.deleted ? (teacher.deletedDate || todayISO()) : null,
    effectiveInactiveFrom(teacher),
  ].filter(cutoff => cutoff && cutoff <= end);
  if (cutoffs.length) {
    const firstIneligibleDate = cutoffs.sort()[0];
    const previous = new Date(firstIneligibleDate + "T00:00:00");
    previous.setDate(previous.getDate() - 1);
    const lastEligibleDate = `${previous.getFullYear()}-${String(previous.getMonth() + 1).padStart(2, "0")}-${String(previous.getDate()).padStart(2, "0")}`;
    if (lastEligibleDate < max) max = lastEligibleDate;
  }
  return { min, max };
}
function monthlyEntryDateError(mk, teacher, dateStr) {
  if (!dateStr) return "Select an entry date.";
  const { start, end } = monthBounds(mk);
  if (dateStr < start || dateStr > end) return "Entry date must fall within the selected month.";
  if (dateStr > todayISO()) return "Entry date cannot be in the future.";
  return teacherEntryDateEligibilityError(teacher, dateStr);
}
function defaultDateForMonthlyRecord(mk, teacher, storedDate) {
  const { start, end } = monthBounds(mk);
  if (storedDate && storedDate >= start && storedDate <= end) return storedDate;
  return defaultDateForTeacherMonth(mk, teacher);
}
// Historical date eligibility is used by reports to retain valid records
// from before a teacher was deleted. Data-entry pages use the stricter
// teachersForEntryDate helper below.
function teachersForDate(teachers, dateStr) {
  return (teachers || []).filter(t => !teacherDateEligibilityError(t, dateStr));
}
function teachersForEntryDate(teachers, dateStr) {
  return (teachers || []).filter(t => !teacherEntryDateEligibilityError(t, dateStr));
}

/* ---------------------------- class-type filter -----------------------------
   Purely a Coordinator-side display filter over each teacher's EXISTING
   `classes` array from Teacher Management (e.g. "EY1", "EY-1", "RY2") — no
   new class-assignment data is introduced or stored anywhere. The class TYPE
   is just the leading letters of a class code, so "EY1", "EY-1", and "ey2"
   all resolve to "EY". */
const CLASS_TYPES = ["EY", "RY", "PY", "IY"];
function classTypeOf(classCode) {
  if (!classCode) return null;
  // Normalize before detecting the class type: uppercase the value, then
  // strip the optional hyphen between the class type and its number, so
  // "py1", "PY1", "Py1", "py-1", and "PY-1" all normalize to "PY1" before
  // the leading letters are extracted. This never touches the teacher's
  // actually stored class value (e.g. in Teacher Management) — the
  // normalization only happens here, at the moment of determining class
  // type for filtering.
  const normalized = String(classCode).trim().toUpperCase().replace(/-/g, "");
  const match = normalized.match(/^([A-Z]+)/);
  return match ? match[1] : null;
}
function teacherMatchesClassType(teacher, classType) {
  if (!classType || classType === "all") return true;
  return (teacher.classes || []).some(c => classTypeOf(c) === classType);
}
// Same idea as above, but against a SET of class types at once — used for a
// Coordinator's assigned class types (e.g. EY + PY), which are OR'd together.
function teacherMatchesAnyClassType(teacher, classTypes) {
  if (!classTypes || !classTypes.length) return true;
  return (teacher.classes || []).some(c => classTypes.includes(classTypeOf(c)));
}
// For tables with one row per class/subject ASSIGNMENT (Syllabus, Assessment)
// rather than one row per teacher: a teacher can teach multiple classes
// (e.g. PY-1 and EY-2), and selecting a class type must filter each row by
// its OWN class value, not include every row just because the teacher has
// at least one matching class elsewhere. `classFilter` uses the same value
// space as the ClassTypeFilter dropdown: "all", "assigned" (a Coordinator's
// assigned set), or one specific type (e.g. "PY").
function rowMatchesClassFilter(classCode, classFilter, assignedClassTypes) {
  if (!classFilter || classFilter === "all") return true;
  const type = classTypeOf(classCode);
  if (classFilter === "assigned") return (assignedClassTypes || []).includes(type);
  return type === classFilter;
}
// Small reusable dropdown for the entry pages below. When `assignedTypes` is
// given (a Coordinator's assigned class types from Coordinator Management),
// an extra "My Classes" option is offered representing that assigned set —
// this is what pages default to for a scoped Coordinator. "All Classes" and
// the individual EY/RY/PY/IY options always remain available underneath it,
// so full access to every teacher is never removed, only the default view.
function ClassTypeFilter({ value, onChange, assignedTypes }) {
  return (
    <select value={value} onChange={e => onChange(e.target.value)} aria-label="Filter by class type">
      {assignedTypes && assignedTypes.length > 0 && (
        <option value="assigned">My Classes ({assignedTypes.join(", ")})</option>
      )}
      <option value="all">All Classes</option>
      {CLASS_TYPES.map(ct => <option key={ct} value={ct}>{ct}</option>)}
    </select>
  );
}
// Looks up the CURRENT assigned class types for the logged-in Coordinator,
// fresh from data.coordinators every time it's called (never from the login
// `user` object, which is a point-in-time snapshot) — so Principal edits to
// a Coordinator's assignment are reflected immediately without re-login.
function getCoordinatorClassTypes(data, user) {
  if (!user || user.role !== "coordinator") return [];
  const c = (data.coordinators || []).find(c => c.id === user.id);
  return c?.classTypes || [];
}
function statusLabel(score) {
  if (score >= 90) return { label: "Excellent", tone: "sage" };
  if (score >= 75) return { label: "Good", tone: "lavender" };
  if (score >= 60) return { label: "Satisfactory", tone: "terracotta" };
  return { label: "Needs Attention", tone: "rose" };
}

/* ---------------------------- seed data --------------------------------- */

function seedData() {
  // The app starts with NO teacher accounts and no teacher-specific records.
  // Only the Principal and the two Coordinators exist (credentials below are
  // unchanged). Teachers are added by a Coordinator in Teacher Management.
  return {
    principal: { username: "charcheeta.pattnaik", name: "Charcheeta Pattnaik", email: "" },
    coordinators: [
      { id: uid("co"), username: "pallavi.mitra", name: "Pallavi Mitra", email: "", active: true, deleted: false, deletedDate: null, classTypes: [] },
      { id: uid("co"), username: "sindhoori.selvaraj", name: "Sindhoori Selvaraj", email: "", active: true, deleted: false, deletedDate: null, classTypes: [] },
    ],
    teachers: [],
    assessmentCriteria: JSON.parse(JSON.stringify(DEFAULT_ASSESSMENT_CRITERIA)),
    assessmentCriteriaByMonth: {},
    disciplineCriteria: [...DEFAULT_DISCIPLINE_CRITERIA],
    monthly: {},
    clubLog: [],
    leaderboard: {},
    reward: {},
    auditLog: [],
    holidays: [],
    demoTeachersCleared: true,
  };
}

function computeTop3(teachers, monthly, mk, criteria, data) {
  // Eligibility reuses the exact same per-component completeness check that
  // drives the Incomplete Evaluations list (getMissingEvalComponents) — a
  // teacher missing even one required evaluation component for the month is
  // excluded from ranking entirely. Scoring itself (calcOverall) is untouched.
  const scored = teachersForMonth(teachers, mk)
    .filter(t => !t.deleted && getMissingEvalComponents(monthly?.[t.id]?.[mk], t, criteria, data, mk).length === 0)
    .map(t => ({ teacherId: t.id, name: t.name, score: calcOverall(monthly?.[t.id]?.[mk], t, criteria, data, mk).overall }));
  scored.sort((a, b) => b.score - a.score);
  // Dense ranking: equal scores share the exact same position — never
  // broken by attendance, name, insertion order, or any other secondary
  // key. Only positions 1, 2 and 3 are kept; everyone else is dropped,
  // however many teachers happen to tie into those first three positions
  // (e.g. two teachers tied for position 1 plus one at position 2 returns
  // 3 entries covering only 2 positions; a tie AT position 3 can return
  // more than 3 entries total). Each returned entry carries its own
  // `position` (1/2/3) — consumers must render medals/headers from that
  // field, never from the entry's index in this array.
  let position = 0;
  let lastScore = null;
  const ranked = scored.map(s => {
    if (lastScore === null || s.score !== lastScore) { position += 1; lastScore = s.score; }
    return { ...s, position };
  });
  return ranked.filter(s => s.position <= 3);
}

// Medal for a computeTop3() entry's `position` field (1/2/3 — dense-ranked,
// so tied teachers share the same medal) — every leaderboard display below
// renders from this, never from the entry's array index, since ties can
// make those two things diverge.
const POSITION_MEDAL = { 1: "🥇", 2: "🥈", 3: "🥉" };

/* ---------------------------- scoring ------------------------------------ */

function emptyRecord() { return { attendance: {}, syllabus: [], assessment: [], assessmentGeneral: { marks: {}, touched: false }, discipline: { observations: [] }, initiative: { entries: [] }, remarks: "" }; }

/* ---------------------------- assignment-row sync ---------------------------
   Syllabus and Assessment each store one row per teacher class/subject
   assignment (id "syl_"+assignmentId / "asm_"+assignmentId). This reconciles
   stored rows against the teacher's CURRENT assignments (Teacher Management
   is the single source of truth) every time they're read or written, and
   splits the result into two parts:
     - `visible`: one row per CURRENT assignment. An assignment that still
       exists keeps its stored planned/completed or marks values exactly as
       they are — only its class/subject label is refreshed. A newly-added
       assignment gets a fresh row. This is the ONLY thing ever rendered in
       an entry table or offered for editing, so a removed class/subject
       immediately stops appearing anywhere.
     - `orphaned`: rows whose assignment has since been removed. These are
       never displayed or offered for editing again, but callers must still
       write them back to storage unchanged when persisting an edit — so
       already-entered historical data for a removed assignment is never
       deleted, and still counts toward whatever month's score it was
       entered for (calcSyllabus/calcAssessment read the full stored array,
       not this display-filtered `visible` list).
   No scoring calculation reads class/subject, so refreshing these labels can
   never affect any score. */
function reconcileAssignmentRows(existingRows, currentAssignments, idPrefix, makeDefaultData) {
  const rows = existingRows || [];
  const byId = new Map(rows.map(r => [r.id, r]));
  const visible = (currentAssignments || []).map(a => {
    const rowId = idPrefix + a.id;
    const existing = byId.get(rowId);
    byId.delete(rowId);
    return existing ? { ...existing, class: a.class, subject: a.subject } : { id: rowId, class: a.class, subject: a.subject, ...makeDefaultData() };
  });
  const orphaned = Array.from(byId.values());
  return { visible, orphaned };
}

// When an assignment is removed and the exact same class+subject is later
// re-added, the re-added assignment gets a brand-new id (see
// TeacherEditModal's "Add" button), so the OLD row for that class+subject
// becomes an orphan (no current assignment matches its id any more) while a
// NEW row is created for the replacement. Both rows can end up `touched` in
// the very same month's stored record, which would silently double-count
// that one class+subject slot in the score. This keeps every row EXCEPT an
// orphaned row whose class+subject is now occupied by a CURRENT assignment
// — i.e. only a row that has genuinely been superseded by its own re-added
// replacement is excluded, and only from the SCORE (never deleted from
// storage — reconcileAssignmentRows' own display/orphan-preservation
// behavior is completely unaffected, and so is every other, unrelated
// teacher or month). An orphaned row with no current same-class+subject
// replacement — a plain, non-reassigned removal — keeps counting exactly
// as it always has, preserving historical monthly reports unchanged.
function rowsForScoring(storedRows, teacher, idPrefix) {
  const { visible, orphaned } = reconcileAssignmentRows(storedRows, teacher?.assignments || [], idPrefix, () => ({}));
  const visibleKeys = new Set(visible.map(r => `${r.class}\u0000${r.subject}`));
  const keptOrphaned = orphaned.filter(r => !visibleKeys.has(`${r.class}\u0000${r.subject}`));
  return [...visible, ...keptOrphaned];
}

// School-wide holidays live as one flat list of "YYYY-MM-DD" strings on
// `data.holidays` — never as a per-teacher attendance record — so a single
// check here is the one source of truth everywhere a date's holiday status
// matters (Daily Entry, Attendance Overview, and the completion logic).
// Takes the `holidays` array directly (not the whole `data` object) so it
// can be called from places that only have that list in scope, like
// computeTop3, without needing the full data object threaded through too.
// Every Sunday (any month/year, past or future) is an automatic school
// holiday computed from the date itself — it is NEVER stored in
// `data.holidays`, so there's nothing to clear, migrate or forget, and
// removing manually declared holidays can't turn a Sunday back into a
// working day. `data.holidays` holds only the manual, non-Sunday ones.
function isHoliday(holidays, dateStr) {
  if (typeof dateStr === "string" && isSunday(dateStr)) return true;
  return Array.isArray(holidays) && holidays.includes(dateStr);
}

// Every teacher (regardless of month/filter) who already has a real
// attendance entry logged for the given date — used to block marking that
// date as a holiday until those entries are resolved, so an existing record
// is never silently overwritten or deleted by the holiday action.
function teachersWithAttendanceOn(data, dateStr) {
  const mk = dateStr.slice(0, 7);
  return (data.teachers || []).filter(t => !!data.monthly?.[t.id]?.[mk]?.attendance?.[dateStr]);
}

function calcAttendance(attendance) {
  // Sundays are automatic holidays: any record already saved on a Sunday is
  // kept in storage untouched but ignored here, so it can't affect the score.
  const entries = Object.entries(attendance || {}).filter(([d]) => !isSunday(d));
  if (!entries.length) return { percentage: null, points: 0, score20: 0, count: 0 };
  let total = 0;
  entries.forEach(([, code]) => { total += ATT_MAP[code]?.points ?? 0; });
  const avg = total / entries.length;
  return { percentage: round1(avg * 100), points: round1(total), score20: round1(clamp(avg, 0, 1) * 20), count: entries.length, avgRaw: avg };
}

// `teacher` is optional — when provided, rows are first passed through
// rowsForScoring() to exclude any orphaned row that's been superseded by a
// re-added assignment for the same class+subject (see Issue 6 above).
// Callers that already pass a pre-reconciled, current-only row list (no
// orphans to worry about) can omit it and behavior is unchanged.
function calcSyllabus(rows, teacher) {
  const applicable = teacher ? rowsForScoring(rows, teacher, "syl_") : (rows || []);
  if (!applicable.length) return { percentage: null, score25: 0 };
  const pcts = applicable.filter(r => r.planned > 0).map(r => (r.completed / r.planned) * 100);
  if (!pcts.length) return { percentage: null, score25: 0 };
  const avg = pcts.reduce((a, b) => a + b, 0) / pcts.length;
  return { percentage: round1(avg), score25: round1((avg / 100) * 25) };
}

// THE single shared Assessment & Evaluation row-percentage formula — used by
// calcAssessment below AND by every page that displays a per-row percentage
// directly (Coordinator Assessment entry page, Teacher's own Assessment
// page), so there is exactly one place this math can ever be done. The
// denominator is always the CURRENT, canonical criteria list length (as
// configured in Manage Criteria) and the numerator only counts marks for
// criteria that are STILL in that list — never `Object.values(marks).length`,
// which could silently drift from the real criteria count (e.g. a stored row
// predating a since-added/removed criterion). 4 of 5 criteria completed is
// always 80%, never 100%.
function assessmentRowPercentage(row, critList) {
  if (!critList || !critList.length) return 0;
  const done = critList.filter(c => !!(row?.marks || {})[c]).length;
  return round1((done / critList.length) * 100);
}

// THE single shared Assessment & Evaluation percentage calculation — every
// page (Coordinator entry, Teacher's own view, both Dashboards, Reports)
// must go through this function rather than recomputing the percentage
// inline, so they can never again disagree with each other.
//
// What this fixes vs the old math:
//   1. Uses assessmentRowPercentage (see above) instead of
//      `Object.values(r.marks).length` as the denominator.
//   2. A row only counts toward the average once it has actually been
//      touched (`r.touched`) — an auto-created but never-interacted-with
//      row (e.g. a second class/subject the Coordinator hasn't gotten to
//      yet) is excluded entirely rather than silently averaged in as a
//      genuine 0%. A row that WAS touched and genuinely has 0 criteria met
//      still correctly produces 0%, since that's a real submitted result.
// Resolves which criteria LIST a given monthly record's Assessment score
// must be calculated against. If that record already carries a frozen
// `assessmentCriteriaSnapshot` (set the first time its Assessment was ever
// touched — see toggleMark in AssessmentEntryPage), that snapshot is used
// unconditionally, so a later change to the live Manage Criteria list can
// never retroactively change an already-evaluated historical month. A
// record with no snapshot yet (never touched, or saved before this
// mechanism existed) simply falls back to the current live list, exactly
// as before.
// Assessment criteria are per-month, not global: each month may have its own
// current (editable, pre-lock) criteria list, stored in
// `data.assessmentCriteriaByMonth[mk]`. Editing a month's criteria writes
// ONLY to `assessmentCriteriaByMonth[mk]` and never touches any other
// month's own entry — so September, August, etc. are never overwritten by
// an edit made elsewhere. This is deliberately NOT a full versioning
// system: once a month has any saved assessment entry, its historical
// meaning is instead pinned by `assessmentCriteriaSnapshot` on each record
// (see `criteriaListFor` below), so this per-month store only ever matters
// for a month's criteria BEFORE it has any entries.
//
// A month with NO configuration of its own inherits the most recently
// configured EARLIER month's list (resolved independently for academic vs.
// activity, since a month might override only one side) — not just the
// global default template. This is resolved at READ time by looking
// backward through whichever months DO have their own override; nothing is
// ever copied forward into intervening months, so "configuring November"
// only ever writes November's own entry, and December (with no entry of
// its own) simply resolves to November's at read time, exactly like every
// other month after it until a later month gets its own override.
function resolveCriteriaForMonth(data, mk, kind) {
  const byMonth = data.assessmentCriteriaByMonth;
  if (byMonth?.[mk]?.[kind]) return byMonth[mk][kind];
  if (byMonth) {
    // The nearest EARLIER month (by key, "YYYY-MM" sorts chronologically)
    // that has its own override for this kind — never a later month, and
    // never one that only overrides the OTHER kind.
    const earlier = Object.keys(byMonth).filter(m => m < mk && byMonth[m]?.[kind]).sort().pop();
    if (earlier) return byMonth[earlier][kind];
  }
  // No earlier configured month at all — fall back to the shared default.
  return data.assessmentCriteria[kind];
}

function getMonthCriteria(data, mk) {
  return {
    academic: resolveCriteriaForMonth(data, mk, "academic"),
    activity: resolveCriteriaForMonth(data, mk, "activity"),
  };
}

function criteriaListFor(rec, teacher, criteria) {
  if (rec?.assessmentCriteriaSnapshot && rec.assessmentCriteriaSnapshot.length) return rec.assessmentCriteriaSnapshot;
  const isActivity = teacher?.role === "activity";
  const fallback = isActivity ? DEFAULT_ASSESSMENT_CRITERIA.activity : DEFAULT_ASSESSMENT_CRITERIA.academic;
  return (criteria && (isActivity ? criteria.activity : criteria.academic)) || fallback;
}

function calcAssessment(rec, teacher, criteria) {
  const isActivity = teacher?.role === "activity";
  const critList = criteriaListFor(rec, teacher, criteria);
  // Academic teachers: dedupe through rowsForScoring() so a re-added
  // assignment's orphaned predecessor can never double-count alongside it
  // (see Issue 6 / rowsForScoring above). Activity teachers have a single
  // whole-teacher record with no per-assignment rows, so there is nothing
  // to dedupe for them.
  const sourceRows = isActivity ? [rec?.assessmentGeneral].filter(Boolean) : rowsForScoring(rec?.assessment, teacher, "asm_");
  const rows = sourceRows.filter(r => r && r.touched);
  if (!rows.length || !critList.length) return { percentage: null, score25: 0 };
  const pcts = rows.map(r => assessmentRowPercentage(r, critList));
  const avg = pcts.reduce((a, b) => a + b, 0) / pcts.length;
  return { percentage: round1(avg), score25: round1((avg / 100) * 25) };
}

function calcDiscipline(rec) {
  const obs = rec?.discipline?.observations || [];
  if (!obs.length) return { avgRating: null, score25: 0 };
  let sum = 0, count = 0;
  obs.forEach(o => Object.values(o.ratings || {}).forEach(v => { sum += v; count++; }));
  if (!count) return { avgRating: null, score25: 0 };
  const avg = sum / count;
  return { avgRating: round1(avg), score25: round1((avg / 5) * 25) };
}

// Initiative is now stored as a list of dated entries (like Classroom
// Observations) rather than one overwritable set of values — see
// ClassroomEntryPage's Initiative tab. The scoring formula itself is
// unchanged: it still averages whichever individual ratings (>0) exist and
// uses that average directly as the /5 score. For a single entry this
// produces the exact same result as before; multiple entries in a month
// simply pool all their ratings into that same average.
function calcInitiative(rec) {
  const entries = rec?.initiative?.entries || [];
  if (!entries.length) return { avg: null, score5: 0 };
  const vals = [];
  entries.forEach(e => {
    if (e.softboard > 0) vals.push(e.softboard);
    if (e.participation > 0) vals.push(e.participation);
  });
  if (!vals.length) return { avg: null, score5: 0 };
  const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
  return { avg: round1(avg), score5: round1(avg) };
}

// `data` and `mk` are optional (trailing) — pass them whenever available so
// the `evaluated` flag's attendance check uses the real date-by-date
// completion rule (see isFactorComplete/isAttendanceFullyEntered) instead
// of falling back to the older, weaker "at least one entry exists" check.
// Every call site in this app now supplies them.
function calcOverall(rec, teacher, criteria, data, mk) {
  const r = rec || emptyRecord();
  const att = calcAttendance(r.attendance);
  const syl = calcSyllabus(r.syllabus, teacher);
  const asm = calcAssessment(r, teacher, criteria);
  const disc = calcDiscipline(r);
  const init = calcInitiative(r);
  const overall = round1(att.score20 + syl.score25 + asm.score25 + disc.score25 + init.score5);
  const factors = { attendance: att, syllabus: syl, assessment: asm, discipline: disc, initiative: init };
  // `evaluated` must mean exactly what Incomplete Evaluations already means:
  // ALL FIVE factors complete, using the same isFactorComplete() checks it
  // uses (which, for Syllabus/Assessment, correctly requires every required
  // class/subject row to be entered, and for Attendance, every required
  // date up to today/month-end excluding holidays — not just "some data
  // exists" the way the old checks did). isFactorComplete() never calls
  // calcOverall(), so this has no recursion risk. A partial `overall` score
  // is still computed above and returned regardless — only this flag
  // changes, nothing about how factor scores themselves are calculated.
  const evaluated = ["attendance", "syllabus", "assessment", "discipline", "initiative"]
    .every(k => isFactorComplete(r, teacher, k, data, mk));
  return { overall, factors, evaluated };
}

/* ---------------------------- incomplete evaluations ------------------------------
   "Incomplete" is determined purely from whether the required data has been
   entered — the exact same per-factor null/count checks that already make up
   calcOverall()'s `evaluated` flag above (att.count>0, percentage!==null,
   avgRating!==null, avg!==null). This intentionally does NOT look at score
   values, so a legitimately-earned 0 is never mistaken for missing data, and
   it never diverges from what "Evaluated This Month" already means elsewhere
   in the app — this just exposes that same determination per component
   instead of as one combined boolean, plus where to send the Coordinator to
   fix each one. No scoring calculation is touched or duplicated. */

// Every calendar date within month `mk` that attendance is actually
// REQUIRED for this teacher: within their active window (same per-date
// eligibility teachersForDate already uses for Daily Entry/Attendance
// Overview), not a school-wide holiday, and not after the cutoff — the
// month's last day for a historical month, or today for the current month
// (never a future date, and a historical month is always judged against
// ITS OWN dates, never today's, so it doesn't flip to "complete" merely
// because the calendar has since moved on). Capping at min(monthEnd, today)
// unifies both cases without having to special-case "is this the current
// month".
function requiredAttendanceDatesForTeacher(data, teacher, mk) {
  if (!teacher) return [];
  const { start, end } = monthBounds(mk);
  const today = todayISO();
  const cutoff = end < today ? end : today;
  if (cutoff < start) return []; // the whole month is still in the future
  const dim = daysInMonth(mk);
  const required = [];
  for (let d = 1; d <= dim; d++) {
    const dateStr = mk + "-" + String(d).padStart(2, "0");
    if (dateStr > cutoff) break;
    if (!teachersForDate([teacher], dateStr).length) continue; // before joining / after deletion or deactivation
    // Automatic Sunday holidays and manually marked ones are both excluded
    // (isHoliday covers both). Saturdays are NOT excluded automatically.
    if (isHoliday(data.holidays, dateStr)) continue;
    // A past period the teacher was deactivated for (recorded when they were
    // reactivated) stays excluded, so reactivating never turns an already
    // evaluated historical month back into "In Progress".
    if (inRecordedInactiveGap(teacher, dateStr)) continue;
    required.push(dateStr);
  }
  return required;
}
function isSunday(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(y, m - 1, d).getDay() === 0;
}
// `inactiveGaps` is [{ from, to }] (from inclusive, to exclusive), appended
// only when a deactivated teacher is reactivated. Absent on older data.
function inRecordedInactiveGap(teacher, dateStr) {
  return (teacher?.inactiveGaps || []).some(g => dateStr >= g.from && dateStr < g.to);
}
// Attendance is "fully entered" only once every REQUIRED date (see above)
// actually has an entry — not merely "at least one entry exists anywhere",
// which would call a month complete after a single day's entry. A teacher
// with no required dates yet (e.g. the month just started and today is a
// holiday, or they joined after today) has nothing to show as missing, so
// this reads as not-yet-complete rather than vacuously complete, matching
// the same "empty visible list = incomplete" convention
// isSyllabusFullyEntered/isAssessmentFullyEntered already use below.
function isAttendanceFullyEntered(data, teacher, mk, rec) {
  const required = requiredAttendanceDatesForTeacher(data, teacher, mk);
  if (!required.length) return false;
  const attendance = rec?.attendance || {};
  return required.every(d => !!attendance[d]);
}
// Which specific required dates are still missing an entry, for the
// Incomplete Evaluations dashboard — mirrors missingSyllabusRowLabels /
// missingAssessmentRowLabels.
function missingAttendanceDateLabels(data, teacher, mk, rec) {
  const required = requiredAttendanceDatesForTeacher(data, teacher, mk);
  const attendance = rec?.attendance || {};
  return required.filter(d => !attendance[d]).map(d => formatDateDisplay(d));
}

// Syllabus needs one extra check specifically for Incomplete Evaluations
// (not for the score, which is untouched): a row with Planned = 0 AND
// Completed = 0 has never actually been entered — it's "Not Evaluated Yet",
// not a genuinely-completed 0%. calcSyllabus() already ignores such rows
// when averaging (so the score is unaffected), but a teacher with, say, two
// class assignments where only one has ever been touched should still show
// up here as incomplete for Syllabus, even though the touched row alone
// already makes calcSyllabus's percentage non-null. Only CURRENT assignment
// rows are checked — historical rows for a since-removed assignment are
// ignored, exactly like everywhere else that reads reconcileAssignmentRows.
function isSyllabusFullyEntered(rec, teacher) {
  const currentAssignments = (teacher?.assignments && teacher.assignments.length)
    ? teacher.assignments
    : [{ id: "gen", class: "General", subject: (teacher?.subjects && teacher.subjects[0]) || "Activity" }];
  const { visible } = reconcileAssignmentRows(rec?.syllabus, currentAssignments, "syl_", () => ({ planned: 0, completed: 0 }));
  if (!visible.length) return false;
  return visible.every(r => !(r.planned === 0 && r.completed === 0));
}
// Which specific class/subject rows are still missing, for the Incomplete
// Evaluations dashboard's "Kevin | Syllabus/Curriculum Completion — PY2
// Math" style detail.
function missingSyllabusRowLabels(rec, teacher) {
  const currentAssignments = (teacher?.assignments && teacher.assignments.length)
    ? teacher.assignments
    : [{ id: "gen", class: "General", subject: (teacher?.subjects && teacher.subjects[0]) || "Activity" }];
  const { visible } = reconcileAssignmentRows(rec?.syllabus, currentAssignments, "syl_", () => ({ planned: 0, completed: 0 }));
  return visible.filter(r => r.planned === 0 && r.completed === 0).map(r => `${r.class} ${r.subject}`);
}

// Assessment rows are boolean checkboxes, so "all false" alone can't tell a
// genuinely-failed criterion apart from a row nobody has touched yet (the
// same ambiguity calcSyllabus avoids using Planned=0). Each row/general
// record now carries an explicit `touched` flag, set the first time the
// Coordinator toggles any checkbox on it (see AssessmentEntryPage's
// toggleMark) — untouched rows stay `touched:false` even though they still
// exist in storage (created automatically so they can be displayed/edited).
function isAssessmentFullyEntered(rec, teacher) {
  if (teacher?.role === "activity") return !!rec?.assessmentGeneral?.touched;
  const { visible } = reconcileAssignmentRows(rec?.assessment, teacher?.assignments || [], "asm_", () => ({ marks: {}, touched: false }));
  if (!visible.length) return false;
  return visible.every(r => r.touched);
}
function missingAssessmentRowLabels(rec, teacher) {
  if (teacher?.role === "activity") return [];
  const { visible } = reconcileAssignmentRows(rec?.assessment, teacher?.assignments || [], "asm_", () => ({ marks: {}, touched: false }));
  return visible.filter(r => !r.touched).map(r => `${r.class} ${r.subject}`);
}

const INCOMPLETE_EVAL_COMPONENTS = [
  { key: "attendance", label: "Attendance & Punctuality", page: "attendance", isComplete: f => f.attendance.count > 0 },
  { key: "syllabus", label: "Syllabus/Curriculum Completion", page: "syllabus", isComplete: f => f.syllabus.percentage !== null },
  { key: "assessment", label: "Assessment & Evaluation", page: "assessment", isComplete: f => f.assessment.percentage !== null },
  { key: "discipline", label: "Classroom Discipline & Management", page: "classroom", tab: "observation", isComplete: f => f.discipline.avgRating !== null },
  { key: "initiative", label: "Teacher Responsibility & Initiative", page: "classroom", tab: "initiative", isComplete: f => f.initiative.avg !== null },
];
function getMissingEvalComponents(rec, teacher, criteria, data, mk, classTypes = []) {
  const scopeAssignments = classTypes.length > 0
    && teacher?.role !== "activity"
    && teacher?.assignments?.length > 0;
  const scopedAssignments = scopeAssignments
    ? teacher.assignments.filter(a => classTypes.includes(classTypeOf(a.class)))
    : null;
  const hasAssignmentsInScope = !scopeAssignments || scopedAssignments.length > 0;
  const scopedTeacher = scopedAssignments ? { ...teacher, assignments: scopedAssignments } : teacher;
  const { factors } = calcOverall(rec, teacher, criteria, data, mk);
  return INCOMPLETE_EVAL_COMPONENTS
    .filter(c => {
      if (c.key === "syllabus") return hasAssignmentsInScope && !isSyllabusFullyEntered(rec, scopedTeacher);
      if (c.key === "assessment") return hasAssignmentsInScope && !isAssessmentFullyEntered(rec, scopedTeacher);
      if (c.key === "attendance") return !isFactorComplete(rec, teacher, "attendance", data, mk);
      return !c.isComplete(factors);
    })
    .map(c => {
      if (c.key === "syllabus") {
        const detail = missingSyllabusRowLabels(rec, scopedTeacher);
        return detail.length ? { ...c, detail } : c;
      }
      if (c.key === "attendance" && data && mk) {
        const detail = missingAttendanceDateLabels(data, teacher, mk, rec);
        if (detail.length) return { ...c, detail };
        // Nothing is due yet (e.g. only Sundays/holidays have elapsed, or the
        // teacher hasn't joined yet) — explain it instead of showing an
        // unexplained empty list. This is not treated as full attendance.
        if (!requiredAttendanceDatesForTeacher(data, teacher, mk).length) return { ...c, detail: ["No attendance due yet"] };
        return c;
      }
      if (c.key === "assessment") {
        const detail = missingAssessmentRowLabels(rec, scopedTeacher);
        return detail.length ? { ...c, detail } : c;
      }
      return c;
    });
}

const IMPROVEMENT_MIN_WORKING_DAYS = 20;
const IMPROVEMENT_SCORE_THRESHOLD = 50;

// "Working/evaluation days completed" for a month = the number of days that
// actually have an attendance entry logged (per the Attendance & Punctuality
// rule: "No Entry = Not Counted"), taken as the furthest-along active
// teacher's count. This deliberately ignores calendar days so a month that's
// only 5 school-days in doesn't get treated as 20 just because 20 dates have
// passed on the calendar.
function workingDaysCompleted(data, mk) {
  const counts = teachersForMonth(data.teachers, mk).map(t => calcAttendance(data.monthly?.[t.id]?.[mk]?.attendance).count);
  return counts.length ? Math.max(...counts) : 0;
}

/* ---------------------------- storage io ---------------------------------- */

// Required login accounts. Fixed, single Principal + exactly two
// Coordinators (this app has no "add coordinator" feature), matched by
// position — the same shape seedData() has always produced.
const REQUIRED_PRINCIPAL = { username: "charcheeta.pattnaik", name: "Charcheeta Pattnaik" };
const REQUIRED_COORDINATORS = [
  { username: "pallavi.mitra", name: "Pallavi Mitra" },
  { username: "sindhoori.selvaraj", name: "Sindhoori Selvaraj" },
];

// One-time login-credential migration for data that was already saved to
// window.storage before the credentials above were introduced. Only the
// principal's and coordinators' username/password/name fields are patched
// in place (coordinator `id`s, and every other stored field — teachers,
// monthly records, club logs, leaderboard, reward, criteria — are left
// completely untouched). Returns whether anything actually changed so the
// caller only re-saves when needed.
//
// Genuinely one-time: guarded by data.loginCredentialsMigrated. Without this
// flag, the username !== REQUIRED comparison below would fire on every
// single load for any account whose saved username no longer matches the
// hardcoded default — which includes a Coordinator (or the Principal) who
// deliberately changed their own username/password after the real
// migration already ran, silently reverting their edits back to the
// defaults on next refresh. The flag makes the patch apply once, for
// genuinely pre-migration data, and never again afterwards — intentional
// credential edits made after that point are preserved across refreshes.
function migrateLoginCredentials(data) {
  let changed = false;
  if (!data.loginCredentialsMigrated) {
    if (data.principal && data.principal.username !== REQUIRED_PRINCIPAL.username) {
      data.principal = { ...data.principal, ...REQUIRED_PRINCIPAL };
      changed = true;
    }
    if (Array.isArray(data.coordinators)) {
      REQUIRED_COORDINATORS.forEach((required, i) => {
        if (data.coordinators[i] && data.coordinators[i].username !== required.username) {
          data.coordinators[i] = { ...data.coordinators[i], ...required };
          changed = true;
        }
      });
    }
    data.loginCredentialsMigrated = true;
    changed = true;
  }
  if (Array.isArray(data.coordinators)) {
    // Backfill the Coordinator Management lifecycle fields for sessions
    // saved before that feature existed. Existing username/password/name
    // and any other saved fields are left completely untouched.
    data.coordinators.forEach(c => {
      if (c.active === undefined) { c.active = true; changed = true; }
      if (c.deleted === undefined) { c.deleted = false; changed = true; }
      if (c.deletedDate === undefined) { c.deletedDate = null; changed = true; }
      if (!Array.isArray(c.classTypes)) { c.classTypes = []; changed = true; }
    });
  }
  // Backfill the audit log for sessions saved before this feature existed.
  if (!Array.isArray(data.auditLog)) {
    data.auditLog = [];
    changed = true;
  }
  // Backfill school-wide holidays for sessions saved before that feature
  // existed. One flat list of "YYYY-MM-DD" strings, shared across every
  // teacher — never a per-teacher record (see isHoliday/markHoliday).
  if (!Array.isArray(data.holidays)) {
    data.holidays = [];
    changed = true;
  }
  // Backfill `inactiveFrom` for teachers saved before the date-based
  // deactivation window existed. A currently-deactivated teacher with no
  // recorded date defaults to "always inactive" (epoch) rather than
  // guessing a real date, which only affects a teacher who was already
  // deactivated in a pre-existing save — new deactivations always set this
  // correctly going forward.
  if (Array.isArray(data.teachers)) {
    data.teachers.forEach(t => {
      if (t.inactiveFrom === undefined) {
        t.inactiveFrom = t.active === false ? "1970-01-01" : null;
        changed = true;
      }
    });
  }
  return changed;
}

// One-time removal of the DEMO teachers that older versions seeded, for data
// already saved in this browser. Only a teacher that still looks EXACTLY like
// the seeded one is removed — same name AND username as the seed list, the
// seed's default password, the seed's join date and no registered email. A
// teacher a Coordinator added themselves (or edited, e.g. by giving them an
// email) never matches, and the Principal/Coordinator accounts are never
// touched. Their demo month records and club-log rows go with them. Guarded
// by a flag so it runs once and can never recreate or re-delete anything.
const DEMO_TEACHER_SIGNATURES = [
  ["Ayesha Khan", "ayesha.khan"], ["Rohan Mehta", "rohan.mehta"], ["Priya Nair", "priya.nair"],
  ["Karan Suri", "karan.suri"], ["Divya Shah", "divya.shah"],
];
function clearDemoTeachers(data) {
  if (data.demoTeachersCleared) return false;
  data.demoTeachersCleared = true;
  if (!Array.isArray(data.teachers)) return true;
  const isDemo = t => !t.email && t.joinedDate === "2025-06-01"
    && DEMO_TEACHER_SIGNATURES.some(([n, u]) => t.name === n && t.username === u);
  const demoIds = new Set(data.teachers.filter(isDemo).map(t => t.id));
  if (!demoIds.size) return true;
  data.teachers = data.teachers.filter(t => !demoIds.has(t.id));
  demoIds.forEach(id => { if (data.monthly) delete data.monthly[id]; });
  if (Array.isArray(data.clubLog)) data.clubLog = data.clubLog.filter(c => !demoIds.has(c.teacherId));
  // The seeded demo rewards / released-leaderboard marker described those
  // demo teachers; remove them only when they are still the untouched seed values.
  const DEMO_REWARDS = ["Weekend Getaway Voucher", "₹2,000 Book Store Voucher"];
  if (data.reward) Object.keys(data.reward).forEach(k => { if (DEMO_REWARDS.includes(data.reward[k]?.name)) delete data.reward[k]; });
  if (data.leaderboard) Object.keys(data.leaderboard).forEach(k => {
    const v = data.leaderboard[k];
    if (v && v.released === true && Object.keys(v).length === 1) delete data.leaderboard[k];
  });
  return true;
}

// Migrates monthly evaluation records saved before two features existed:
//  - Assessment rows/assessmentGeneral gained an explicit `touched` flag
//    (distinguishing "never entered" from a genuine all-unmet result).
//    Since old data has no such signal, this infers touched=true only when
//    at least one criterion was actually marked met — a reasonable
//    best-effort guess for historical data; it never touches the marks
//    themselves.
//  - Initiative moved from one overwritable set of values to a list of
//    dated entries (like Classroom Observations). Any legacy
//    {softboard, participation, remarkSoft, remarkPart} with a real rating
//    is converted into a single migrated entry; existing values are carried
//    over exactly, nothing is discarded.
// Never touches attendance, syllabus, discipline, scores, or any other data.
function migrateEvaluationRecords(data) {
  let changed = false;
  const monthly = data.monthly || {};
  Object.keys(monthly).forEach(teacherId => {
    const teacherMonths = monthly[teacherId] || {};
    Object.keys(teacherMonths).forEach(mk => {
      const rec = teacherMonths[mk];
      if (!rec) return;
      if (Array.isArray(rec.assessment)) {
        rec.assessment.forEach(row => {
          if (row.touched === undefined) {
            row.touched = Object.values(row.marks || {}).some(Boolean);
            changed = true;
          }
        });
      }
      if (rec.assessmentGeneral && rec.assessmentGeneral.touched === undefined) {
        rec.assessmentGeneral.touched = Object.values(rec.assessmentGeneral.marks || {}).some(Boolean);
        changed = true;
      }
      if (rec.initiative && !Array.isArray(rec.initiative.entries)) {
        const legacy = rec.initiative;
        const hasLegacyData = (legacy.softboard || 0) > 0 || (legacy.participation || 0) > 0;
        rec.initiative = {
          entries: hasLegacyData ? [{
            id: uid("init"), date: mk + "-01",
            softboard: legacy.softboard || 0, participation: legacy.participation || 0,
            remark: legacy.remarkSoft || legacy.remarkPart || "",
          }] : [],
        };
        changed = true;
      }
    });
  });
  return changed;
}

// Temporary frontend-prototype persistence. window.storage only exists inside
// hosts that provide it (e.g. Claude artifacts); in a plain browser it is
// undefined, which used to make EVERY save throw and show "Save failed" (and
// made load fall back to fresh seed data each time). These helpers keep
// window.storage as the first choice when it works, and otherwise use the
// browser's localStorage — so data genuinely persists across refreshes.
// A failure is only reported when NO storage mechanism could save the data.
async function storageRead() {
  if (BACKEND_MODE) return null;
  try {
    if (typeof window !== "undefined" && window.storage && typeof window.storage.get === "function") {
      const res = await window.storage.get(STORAGE_KEY, true);
      if (res && res.value) return res.value;
    }
  } catch (e) { /* fall through to localStorage */ }
  try {
    const v = window.localStorage.getItem(STORAGE_KEY);
    if (v) return v;
  } catch (e) { /* localStorage unavailable */ }
  return null;
}
async function storageWrite(json, { throwOnServerError = false } = {}) {
  if (BACKEND_MODE) {
    try {
      await backendRequest("/state", { method: "PUT", body: JSON.stringify({ state: JSON.parse(json) }) });
      return true;
    } catch (error) {
      console.error("server save failed", error);
      if (throwOnServerError) throw error;
      return false;
    }
  }
  let ok = false;
  try {
    if (typeof window !== "undefined" && window.storage && typeof window.storage.set === "function") {
      ok = !!(await window.storage.set(STORAGE_KEY, json, true));
    }
  } catch (e) { ok = false; }
  // Also mirror to localStorage so the prototype keeps working (and survives
  // a refresh) even where window.storage is absent or returns a failure.
  try { window.localStorage.setItem(STORAGE_KEY, json); ok = true; } catch (e) { console.error("localStorage save failed", e); }
  return ok;
}

async function loadData() {
  try {
    const raw = await storageRead();
    if (raw) {
      const existing = JSON.parse(raw);
      const changedCredentials = migrateLoginCredentials(existing);
      const changedEvaluations = migrateEvaluationRecords(existing);
      const changedDemo = clearDemoTeachers(existing);
      if (changedCredentials || changedEvaluations || changedDemo) {
        try { await storageWrite(JSON.stringify(existing)); } catch (e) {}
      }
      return existing;
    }
  } catch (e) { /* unreadable -> seed */ }
  const seeded = seedData();
  try { await storageWrite(JSON.stringify(seeded)); } catch (e) {}
  return seeded;
}
// Returns the save outcome so callers can surface a visible error instead of
// failing silently. Backend version conflicts are kept distinct for recovery.
async function saveData(data) {
  try {
    const ok = await storageWrite(JSON.stringify(data), { throwOnServerError: true });
    if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(ok ? "pathway:data-saved" : "pathway:data-save-failed"));
    return { ok, code: ok ? null : "STORAGE_UNAVAILABLE" };
  } catch (e) {
    console.error("save failed", e);
    if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("pathway:data-save-failed"));
    return { ok: false, code: e.code || "SAVE_FAILED" };
  }
}

/* ============================== UI ATOMS ================================= */

function Sparkle({ style }) { return <span className="sparkle" style={style}>✦</span>; }
function Avatar({ name, photo, className = "" }) {
  const initials = (name || "").split(" ").filter(Boolean).map(word => word[0]).slice(0, 2).join("");
  return (
    <span className={`avatar ${className}`.trim()}>
      {photo ? <img src={photo} alt="" /> : initials}
    </span>
  );
}
function TeacherIdentity({ teacher, name, photo, className = "" }) {
  const displayName = name || teacher?.name || "Teacher";
  return (
    <span className={`teacher-identity ${className}`.trim()}>
      <Avatar name={displayName} photo={photo ?? teacher?.profilePhoto} className="avatar-sm" />
      <span>{displayName}</span>
    </span>
  );
}

// Purely decorative botanical line-art sprig (thin curved stem + a few small
// leaves), used for subtle Pinterest-style accents around the branding and
// select card corners. Renders inline via currentColor so size/color/opacity
// are controlled entirely through CSS on the wrapping element — no
// functionality, no interactivity.
function LeafSprig({ className }) {
  return (
    <svg className={className} viewBox="0 0 60 60" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <path d="M6 54C6 54 10 36 24 26C34 19 46 16 54 6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      <path d="M20 34C20 34 13 30 15 21C24 23 27 30 20 34Z" stroke="currentColor" strokeWidth="1.2" fill="currentColor" fillOpacity="0.22" />
      <path d="M33 23C33 23 26 19 28 10C37 12 39 19 33 23Z" stroke="currentColor" strokeWidth="1.2" fill="currentColor" fillOpacity="0.22" />
      <path d="M45 13C45 13 39 10 41 3C48 5 50 11 45 13Z" stroke="currentColor" strokeWidth="1.2" fill="currentColor" fillOpacity="0.22" />
    </svg>
  );
}

function CountUp({ value, decimals = 0, suffix = "" }) {
  const [display, setDisplay] = useState(0);
  const ref = useRef(null);
  useEffect(() => {
    let start = null; const from = 0; const to = value; const dur = 900;
    function step(ts) {
      if (!start) start = ts;
      const p = clamp((ts - start) / dur, 0, 1);
      const eased = 1 - Math.pow(1 - p, 3);
      setDisplay(from + (to - from) * eased);
      if (p < 1) ref.current = requestAnimationFrame(step);
    }
    ref.current = requestAnimationFrame(step);
    return () => cancelAnimationFrame(ref.current);
  }, [value]);
  return <span>{display.toFixed(decimals)}{suffix}</span>;
}

function ScoreRing({ value, size = 120, stroke = 10, label, sub }) {
  const [animated, setAnimated] = useState(0);
  useEffect(() => { const t = setTimeout(() => setAnimated(value), 80); return () => clearTimeout(t); }, [value]);
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const offset = c - (clamp(animated, 0, 100) / 100) * c;
  const tone = value >= 90 ? "var(--sage)" : value >= 75 ? "var(--lavender)" : value >= 60 ? "var(--terracotta)" : "var(--rose)";
  return (
    <div className="score-ring" style={{ width: size, height: size }}>
      <svg width={size} height={size}>
        <circle cx={size / 2} cy={size / 2} r={r} stroke="var(--beige-deep)" strokeWidth={stroke} fill="none" />
        <circle cx={size / 2} cy={size / 2} r={r} stroke={tone} strokeWidth={stroke} fill="none"
          strokeDasharray={c} strokeDashoffset={offset} strokeLinecap="round"
          transform={`rotate(-90 ${size / 2} ${size / 2})`} style={{ transition: "stroke-dashoffset 1s cubic-bezier(.22,1,.36,1)" }} />
      </svg>
      <div className="score-ring-label">
        <div className="score-ring-value"><CountUp value={value} decimals={1} /></div>
        {label && <div className="score-ring-sub">{label}</div>}
        {sub && <div className="score-ring-sub2">{sub}</div>}
      </div>
      {value > 0 && <span className="score-ring-sparkle" key={value}>✦</span>}
    </div>
  );
}

function Badge({ tone = "sage", children }) { return <span className={`badge badge-${tone}`}>{children}</span>; }

function EyeIcon() {
  return (
    <svg width="17" height="17" viewBox="0 0 20 20" fill="none">
      <path d="M1.5 10S4.5 4 10 4s8.5 6 8.5 6-3 6-8.5 6S1.5 10 1.5 10Z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
      <circle cx="10" cy="10" r="2.6" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}
function EyeOffIcon() {
  return (
    <svg width="17" height="17" viewBox="0 0 20 20" fill="none">
      <path d="M2.5 2.5l15 15" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <path d="M8.2 4.4C8.77 4.14 9.37 4 10 4c5.5 0 8.5 6 8.5 6-.55 1.1-1.4 2.35-2.6 3.4M5.6 5.9C3.4 7.3 1.5 10 1.5 10s3 6 8.5 6c1.1 0 2.1-.24 3-.63" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M8.1 8.1a2.6 2.6 0 0 0 3.6 3.7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

// Password input with a built-in show/hide eye toggle. Used on Login and on
// Settings → Change Password (Current / New / Confirm). Purely a display
// affordance — it never touches how credentials are validated or stored.
function PasswordField({ value, onChange, onKeyDown, placeholder, autoComplete, id }) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="password-field">
      <input id={id} type={visible ? "text" : "password"} value={value} onChange={onChange} onKeyDown={onKeyDown} placeholder={placeholder} autoComplete={autoComplete} />
      <button type="button" className="password-toggle" tabIndex={-1} onClick={() => setVisible(v => !v)} aria-label={visible ? "Hide password" : "Show password"} aria-pressed={visible}>
        {visible ? <EyeOffIcon /> : <EyeIcon />}
      </button>
    </div>
  );
}

function StatCard({ label, value, decimals = 0, suffix = "", icon }) {
  return (
    <div className="stat-card">
      <div className="stat-icon">{icon}</div>
      <div className="stat-value"><CountUp value={value} decimals={decimals} suffix={suffix} /></div>
      <div className="stat-label">{label}</div>
    </div>
  );
}

// Tracks every currently-mounted Modal in mount order (module-level, shared
// across all instances) purely so Escape can tell which one is topmost —
// nothing else reads it. When modals are stacked (e.g. a confirmation modal
// opened from within another modal), every mounted Modal's own keydown
// listener fires on Escape; without this, that would call every one of
// their onClose handlers at once and close them all simultaneously instead
// of just the one actually in front.
const modalStack = [];
let modalStackId = 0;

function Modal({ title, onClose, children, wide }) {
  const idRef = useRef(null);
  if (idRef.current === null) idRef.current = ++modalStackId;
  useEffect(() => {
    modalStack.push(idRef.current);
    return () => {
      const i = modalStack.indexOf(idRef.current);
      if (i !== -1) modalStack.splice(i, 1);
    };
  }, []);
  // Escape closes whichever Modal is currently on TOP (the last one
  // mounted) using its own existing onClose — no new close behavior, just
  // a keyboard path to the same one the ✕ button and backdrop click
  // already use, and scoped so it never closes a modal underneath it.
  useEffect(() => {
    function handleKey(e) {
      if (e.key === "Escape" && modalStack[modalStack.length - 1] === idRef.current) onClose();
    }
    document.addEventListener("keydown", handleKey);
    return () => document.removeEventListener("keydown", handleKey);
  }, [onClose]);
  return (
    <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className={"modal" + (wide ? " modal-wide" : "")} role="dialog" aria-modal="true" aria-labelledby={`modal-title-${idRef.current}`}>
        <div className="modal-head">
          <h3 id={`modal-title-${idRef.current}`}>{title}</h3>
          <button className="icon-btn" onClick={onClose} aria-label="Close dialog">✕</button>
        </div>
        <div className="modal-body">{children}</div>
      </div>
    </div>
  );
}

function SavedToast({ show }) {
  if (!show) return null;
  return <div className="saved-toast"><span className="saved-toast-check">✓</span> Saved successfully</div>;
}

// Stays visible after a failed save until dismissed or a later save succeeds.
function SaveErrorToast({ show, conflict, onRetry, onReload, onDismiss }) {
  if (!show) return null;
  const message = conflict
    ? "This save was blocked because the server data changed or its version is unknown. Nothing was overwritten. Copy any unsaved changes, then reload the latest data."
    : BACKEND_MODE
    ? "Couldn't save to the server. Check your connection and retry; recent changes may be lost if you refresh."
    : "Couldn't save — browser storage is full or unavailable. Recent changes may be lost if you refresh.";
  return (
    <div className="saved-toast save-error-toast" role="alert">
      <span>⚠ {message}</span>
      {conflict
        ? <button type="button" className="save-error-retry" onClick={onReload}>Reload latest</button>
        : <button type="button" className="save-error-retry" onClick={onRetry}>Retry</button>}
      <button type="button" className="save-error-dismiss" onClick={onDismiss} aria-label="Dismiss">✕</button>
    </div>
  );
}

function useSavedFlash() {
  const [show, setShow] = useState(false);
  const pendingRef = useRef(false);
  // A ref keeps exactly one pending hide-timer at a time: calling flash()
  // again before the previous 1.6s has elapsed clears that earlier timer
  // instead of letting both race (which could otherwise hide the toast
  // early, right after the second save, instead of extending the visible
  // window). The same ref is also cleared on unmount so a timer never fires
  // setState on a component that's no longer mounted.
  const timerRef = useRef(null);
  const flash = useCallback(() => { pendingRef.current = true; }, []);
  useEffect(() => {
    function saved() {
      if (!pendingRef.current) return;
      pendingRef.current = false;
      setShow(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => { setShow(false); timerRef.current = null; }, 1600);
    }
    function failed() { pendingRef.current = false; }
    window.addEventListener("pathway:data-saved", saved);
    window.addEventListener("pathway:data-save-failed", failed);
    return () => {
      window.removeEventListener("pathway:data-saved", saved);
      window.removeEventListener("pathway:data-save-failed", failed);
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);
  return [show, flash];
}

function MonthNav({ mk, setMk }) {
  // Local draft mirrors the native <input type="month"> so the field can
  // show what the user is mid-typing (including momentarily empty while
  // they clear it) without ever pushing an invalid month key up into app
  // state. Only a genuinely valid "YYYY-MM" value is committed via setMk;
  // app state (mk) therefore never goes NaN-NaN, so Previous/Next and every
  // page/calculation keyed off mk always see a valid month. Leaving the
  // field invalid and clicking away restores it to the last valid month.
  const [draft, setDraft] = useState(mk);
  useEffect(() => { setDraft(mk); }, [mk]);
  const monthValid = isValidMonthKey(mk);
  return (
    <div className="month-nav">
      <button className="icon-btn" onClick={() => { if (monthValid) setMk(shiftMonth(mk, -1)); }} disabled={!monthValid} aria-label="Previous month">‹</button>
      <input
        type="month"
        value={draft}
        onChange={e => { const v = e.target.value; setDraft(v); if (isValidMonthKey(v)) setMk(v); }}
        onBlur={() => { if (!isValidMonthKey(draft)) setDraft(mk); }}
      />
      <button className="icon-btn" onClick={() => { if (monthValid) setMk(shiftMonth(mk, 1)); }} disabled={!monthValid} aria-label="Next month">›</button>
    </div>
  );
}

function EmptyState({ title, body }) {
  return (
    <div className="empty-state">
      <div className="empty-mark">✦</div>
      <div className="empty-title">{title}</div>
      <div className="empty-body">{body}</div>
    </div>
  );
}

/* ===================== PASSWORD RESET & AUTHENTICATION ==================
   Password reset and authentication are powered by Firebase Auth.
   Reset emails are sent directly by Firebase to the user's real email inbox.
   ========================================================================= */
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
// Mirrors what the backend should enforce again.
const PASSWORD_RULES = [
  { key: "len", label: "At least 8 characters", test: p => p.length >= 8 },
  { key: "letter", label: "At least one letter", test: p => /[A-Za-z]/.test(p) },
  { key: "digit", label: "At least one number", test: p => /\d/.test(p) },
];

/* ============================ FORGOT PASSWORD ============================== */

function ForgotPasswordScreen({ onBack }) {
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [submitted, setSubmitted] = useState(false);

  async function handleSendReset() {
    const e = email.trim();
    if (!e) return setError("Please enter your email address.");
    if (!EMAIL_PATTERN.test(e)) return setError("Please enter a valid email address.");
    setBusy(true);
    setError("");

    try {
      await sendPasswordResetEmail(auth, e);
    } catch (err) {
      console.warn("Firebase sendPasswordResetEmail:", err.code);
      if (err.code === "auth/too-many-requests") {
        setBusy(false);
        return setError("Too many requests. Please wait a few minutes and try again.");
      }
      // For any other code, proceed to generic message to avoid disclosing user presence
    }
    setBusy(false);
    setSubmitted(true);
  }

  const onEnter = fn => e => {
    if (e.key === "Enter") {
      e.preventDefault();
      if (!busy) fn();
    }
  };

  return (
    <div className="login-screen">
      <div className="login-decor">
        <Sparkle style={{ top: "8%", left: "12%", fontSize: 22 }} />
        <Sparkle style={{ top: "70%", left: "6%", fontSize: 14 }} />
        <Sparkle style={{ top: "20%", left: "88%", fontSize: 18 }} />
        <Sparkle style={{ top: "80%", left: "90%", fontSize: 26 }} />
      </div>
      <div className="login-card">
        <div className="login-brand">
          <img className="school-logo-login" src="/sri-chaitanya-pathways-logo.jpeg" alt="Sri Chaitanya Future Pathways" />
          <div className="login-brand-text-wrap">
            <div className="login-title">
              <span className="brand-pathway">Pathway</span>
              <span className="brand-excellence-wrap">
                <span className="login-brand-star">✦</span>
                <span className="brand-excellence">Excellence</span>
              </span>
            </div>
          </div>
        </div>

        {submitted ? (
          <div className="login-form">
            <h2 className="fp-heading">Check Your Inbox</h2>
            <div className="fp-info" role="status">
              If this email is registered, a password reset link has been sent. Please check your inbox (and spam folder).
            </div>
            <button className="btn btn-primary btn-block" type="button" onClick={onBack}>
              Back to Login
            </button>
          </div>
        ) : (
          <div className="login-form">
            <h2 className="fp-heading">Forgot Password?</h2>
            <p className="fp-text">Enter your registered email address. We'll send you a link to reset your password.</p>
            <label>Email address
              <input
                type="email"
                value={email}
                onChange={e => { setEmail(e.target.value); setError(""); }}
                onKeyDown={onEnter(handleSendReset)}
                autoComplete="email"
                placeholder="you@school.org"
                disabled={busy}
              />
            </label>
            {error && <div className="form-error" role="alert">{error}</div>}
            <button className="btn btn-primary btn-block" type="button" onClick={handleSendReset} disabled={busy}>
              {busy ? "Sending link…" : "Send Reset Link"}
            </button>
            <button className="fp-link fp-link-center" type="button" onClick={onBack} disabled={busy}>
              ← Back to Login
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/* ============================ LOGIN SCREEN ================================ */

function LoginScreen({ data, serverError, onLogin }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [showForgot, setShowForgot] = useState(false);

  async function submit(e) {
    if (e && e.preventDefault) e.preventDefault();
    const inputVal = email.trim();
    const p = password;
    setError("");

    if (!inputVal || !p) {
      setError("Please enter your email address (or username) and password.");
      return;
    }

    setBusy(true);
    try {
      // 1. Resolve username to email if the user entered a username
      let targetEmail = inputVal;
      if (!targetEmail.includes("@")) {
        try {
          const resolved = await backendRequest("/auth/resolve-email", {
            method: "POST",
            body: JSON.stringify({ identifier: inputVal }),
          });
          if (resolved?.email) {
            targetEmail = resolved.email;
          } else {
            throw new Error("No registered account found with that username.");
          }
        } catch (resolveErr) {
          setError(resolveErr.message || "No registered account found with that username.");
          setBusy(false);
          return;
        }
      }

      // 2. Sign in with Firebase client SDK using resolved email
      const credential = await signInWithEmailAndPassword(auth, targetEmail, p);
      // 3. Obtain Firebase ID token
      const idToken = await credential.user.getIdToken();
      // 4. Exchange ID token with backend for HTTP-only cookie session
      const response = await backendRequest("/auth/firebase-login", {
        method: "POST",
        body: JSON.stringify({ idToken }),
      });
      await onLogin(response.user);
    } catch (err) {
      if (auth.currentUser) {
        try { await firebaseSignOut(auth); } catch {}
      }
      console.warn("Sign-in error:", err);
      let msg = err.message || "We couldn't sign you in. Please check your credentials.";
      if (
        err.code === "auth/invalid-credential" ||
        err.code === "auth/wrong-password"
      ) {
        msg = "Invalid password. If you recently reset your password, please make sure you typed the new one correctly.";
      } else if (err.code === "auth/user-not-found") {
        msg = "No account found with this email. Please check your spelling.";
      } else if (err.code === "auth/invalid-email") {
        msg = "Please enter a valid email address (or registered username).";
      } else if (err.code === "auth/too-many-requests") {
        msg = "Too many failed attempts. Please wait a few minutes and try again.";
      } else if (err.code === "auth/network-request-failed") {
        msg = "Could not reach authentication service. Please check your internet connection.";
      }
      setError(msg);
    } finally {
      setBusy(false);
    }
  }

  function handleKeyDown(e) {
    if (e.key === "Enter") { e.preventDefault(); submit(); }
  }

  if (showForgot) return <ForgotPasswordScreen onBack={() => setShowForgot(false)} />;

  return (
    <div className="login-screen">
      <div className="login-decor">
        <Sparkle style={{ top: "8%", left: "12%", fontSize: 22 }} />
        <Sparkle style={{ top: "70%", left: "6%", fontSize: 14 }} />
        <Sparkle style={{ top: "20%", left: "88%", fontSize: 18 }} />
        <Sparkle style={{ top: "80%", left: "90%", fontSize: 26 }} />
      </div>
      <div className="login-card">
        <div className="login-brand">
          <img className="school-logo-login" src="/sri-chaitanya-pathways-logo.jpeg" alt="Sri Chaitanya Future Pathways" />
          <div className="login-brand-text-wrap">
            <div className="login-title">
              <span className="brand-pathway">Pathway</span>
              <span className="brand-excellence-wrap">
                <span className="login-brand-star">✦</span>
                <span className="brand-excellence">Excellence</span>
              </span>
            </div>
            <div className="login-tagline">Teacher Performance Evaluation &amp; Analytics</div>
          </div>
        </div>

        <div className="login-form">
          <label>Email address or Username
            <input
              type="text"
              value={email}
              onChange={e => setEmail(e.target.value)}
              onKeyDown={handleKeyDown}
              autoComplete="username"
              placeholder="e.g. nanditha.keshav@gmail.com or username"
            />
          </label>
          <label>Password
            <PasswordField
              value={password}
              onChange={e => setPassword(e.target.value)}
              onKeyDown={handleKeyDown}
              autoComplete="current-password"
              placeholder="••••••••"
            />
          </label>
          <div className="fp-forgot-row">
            <button type="button" className="fp-link" onClick={() => setShowForgot(true)}>
              Forgot Password?
            </button>
          </div>
          {serverError && <div className="form-error" role="alert">{serverError}</div>}
          {error && <div className="form-error">{error}</div>}
          <button className="btn btn-primary btn-block" type="button" onClick={submit} disabled={busy}>
            {busy ? "Signing in…" : "Sign in"}
          </button>
        </div>

        <div className="login-foot">Locked out? Use “Forgot Password?” above, or contact your Coordinator.</div>
      </div>
    </div>
  );
}

/* ============================ SIDEBAR / SHELL ============================= */

const NAV = {
  principal: [
    { key: "dashboard", label: "Dashboard", icon: "✦" },
    { key: "teachers", label: "Teachers", icon: "♡" },
    { key: "attendance", label: "Attendance", icon: "◷" },
    { key: "syllabus", label: "Syllabus", icon: "◇" },
    { key: "assessment", label: "Assessment", icon: "✓" },
    { key: "classroom", label: "Classroom Management", icon: "✦" },
    { key: "club", label: "Club Activities", icon: "♧" },
    { key: "reports", label: "Reports", icon: "◫" },
    { key: "coordinatorManagement", label: "Coordinator Management", icon: "🗝" },
    { key: "auditLog", label: "Audit Log", icon: "🔒" },
    { key: "settings", label: "Settings", icon: "⚙" },
  ],
  coordinator: [
    { key: "dashboard", label: "Dashboard", icon: "✦" },
    { key: "teacherManagement", label: "Teacher Management", icon: "♡" },
    { key: "attendance", label: "Attendance", icon: "◷" },
    { key: "syllabus", label: "Syllabus Completion", icon: "◇" },
    { key: "assessment", label: "Assessment & Evaluation", icon: "✓" },
    { key: "classroom", label: "Classroom Observation", icon: "✦" },
    { key: "club", label: "Club Activity Tracking", icon: "♧" },
    { key: "leaderboard", label: "Leaderboard & Reward", icon: "🏆" },
    { key: "reports", label: "Reports", icon: "◫" },
    { key: "auditLog", label: "Audit Log", icon: "🔒" },
    { key: "settings", label: "Settings", icon: "⚙" },
  ],
  teacher: [
    { key: "dashboard", label: "My Dashboard", icon: "✦" },
    { key: "profile", label: "My Profile", icon: "♡" },
    { key: "attendance", label: "My Attendance", icon: "◷" },
    { key: "syllabus", label: "My Syllabus", icon: "◇" },
    { key: "assessment", label: "My Assessment", icon: "✓" },
    { key: "classroom", label: "My Classroom Observation", icon: "✦" },
    { key: "club", label: "My Club Activities", icon: "♧" },
    { key: "history", label: "Performance History", icon: "◫" },
    { key: "leaderboard", label: "Leaderboard", icon: "🏆" },
    { key: "settings", label: "Settings", icon: "⚙" },
  ],
};

function PrincipalEntryMode({ overview, entry, navTarget }) {
  const [mode, setMode] = useState("overview");
  useEffect(() => {
    if (navTarget) setMode("entry");
  }, [navTarget]);
  return (
    <>
      <div className="role-tabs role-tabs-inline">
        <button className={"role-tab" + (mode === "overview" ? " active" : "")} onClick={() => setMode("overview")}>Overview</button>
        <button className={"role-tab" + (mode === "entry" ? " active" : "")} onClick={() => setMode("entry")}>Enter / Edit Records</button>
      </div>
      <div style={{ display: mode === "overview" ? "block" : "none" }}>{overview}</div>
      <div style={{ display: mode === "entry" ? "block" : "none" }}>{entry}</div>
    </>
  );
}

// Longer, descriptive main-page headings for the topbar — separate from the
// short sidebar navigation labels above, which stay exactly as they are.
// Only these four sections get a different heading than their sidebar label;
// every other page still shows its existing NAV label as the heading.
const PAGE_HEADING_OVERRIDES = {
  attendance: "Attendance and Punctuality",
  syllabus: "Syllabus/Curriculum Completion",
  assessment: "Assessment and Evaluation",
  classroom: "Classroom Discipline and Management",
};
function pageHeadingFor(role, active) {
  return PAGE_HEADING_OVERRIDES[active] || NAV[role].find(i => i.key === active)?.label || "";
}

function Sidebar({ role, active, setActive, user, onLogout, mobileOpen, setMobileOpen }) {
  const items = NAV[role];
  return (
    <>
      <aside className={"sidebar" + (mobileOpen ? " open" : "")}>
        <div className="sidebar-brand">
          <span className="sidebar-mark sidebar-school-mark"><img src="/school-crest.png" alt="" /></span>
          <span className="sidebar-brand-text">
            <span className="brand-pathway">Pathway</span>
            <span className="brand-excellence">Excellence</span>
          </span>
        </div>
        <nav>
          {items.map(it => (
            <button key={it.key} className={"nav-item" + (active === it.key ? " active" : "")}
              onClick={() => { setActive(it.key); setMobileOpen(false); }}>
              <span className="nav-icon">{it.icon}</span>{it.label}
            </button>
          ))}
        </nav>
        <div className="sidebar-foot">
          <LeafSprig className="sidebar-foot-leaf" />
          <div className="sidebar-user">
            <Avatar name={user.name} photo={user.profilePhoto} />
            <div>
              <div className="sidebar-user-name">{user.name}</div>
              <div className="sidebar-user-role">{role[0].toUpperCase() + role.slice(1)}</div>
            </div>
          </div>
          <button className="btn btn-ghost btn-block" onClick={onLogout}>Sign out</button>
        </div>
      </aside>
      {mobileOpen && <div className="sidebar-backdrop" onClick={() => setMobileOpen(false)} />}
    </>
  );
}

function Topbar({ title, sub, onMenu, lowered }) {
  return (
    <div className={"topbar" + (lowered ? " topbar-lowered" : "")}>
      <button className="menu-btn" onClick={onMenu}>☰</button>
      <div>
        <h1>{title}</h1>
        {sub && <p>{sub}</p>}
      </div>
    </div>
  );
}

/* ======================= reusable domain widgets =========================== */

function TeacherPickerBar({ teachers, teacherId, setTeacherId, mk, setMk, role }) {
  return (
    <div className="picker-bar">
      <SearchableTeacherSelect teachers={teachers} value={teacherId} onChange={setTeacherId} placeholder="Select teacher…" />
      <MonthNav mk={mk} setMk={setMk} />
    </div>
  );
}

// A single-select teacher dropdown with an in-menu search box, so the
// Coordinator can type part of a name to find a teacher quickly instead of
// scrolling a long list. Used in two ways: as the actual current-teacher
// selector on Classroom Observation (controlled `value`), and as a
// "jump to teacher" control on Assessment/Syllabus's bulk tables, where
// nothing is ever "selected" (value is always null) — picking a name there
// just scrolls to and briefly highlights that teacher's row via onChange,
// reusing each page's own existing direct-navigation highlight mechanism.
function SearchableTeacherSelect({ teachers, value, onChange, placeholder }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const boxRef = useRef(null);
  useEffect(() => {
    function onDocDown(e) { if (boxRef.current && !boxRef.current.contains(e.target)) { setOpen(false); setQuery(""); } }
    document.addEventListener("mousedown", onDocDown);
    return () => document.removeEventListener("mousedown", onDocDown);
  }, []);
  const selected = teachers.find(t => t.id === value) || null;
  const q = query.trim().toLowerCase();
  const filtered = q ? teachers.filter(t => t.name.toLowerCase().includes(q)) : teachers;
  return (
    <div className="searchable-select" ref={boxRef}>
      <button type="button" className="searchable-select-trigger" onClick={() => setOpen(o => !o)} aria-haspopup="listbox" aria-expanded={open}>
        <span className="searchable-select-selected">
          {selected ? <TeacherIdentity teacher={selected} /> : (placeholder || "Select teacher…")}
        </span>
        <span className="searchable-select-caret">▾</span>
      </button>
      {open && (
        <div className="searchable-select-menu" role="listbox">
          <input
            type="text" autoFocus value={query} onChange={e => setQuery(e.target.value)}
            placeholder="Search teacher name…" className="searchable-select-search"
            onKeyDown={e => { if (e.key === "Escape") { setOpen(false); setQuery(""); } }}
          />
          <div className="searchable-select-options">
            {filtered.map(t => (
              <button type="button" key={t.id} role="option" aria-selected={t.id === value}
                className={"searchable-select-option" + (t.id === value ? " selected" : "")}
                onClick={() => { onChange(t.id); setOpen(false); setQuery(""); }}>
                <TeacherIdentity teacher={t} />
                <span className="hint">{t.subjects.join(", ") || "Activity"}</span>
              </button>
            ))}
            {!filtered.length && <div className="searchable-select-empty">No matching teacher.</div>}
          </div>
        </div>
      )}
    </div>
  );
}

function TeacherCard({ teacher, rec, onClick, criteria, data, mk }) {
  const { overall, evaluated } = calcOverall(rec, teacher, criteria, data, mk);
  const st = statusLabel(overall);
  return (
    <button className="teacher-card" onClick={onClick}>
      <div className="teacher-card-top">
        <Avatar name={teacher.name} photo={teacher.profilePhoto} className="avatar-lg" />
        <div>
          <div className="teacher-card-name">{teacher.name}</div>
          <div className="teacher-card-sub">{teacher.subjects.join(", ") || "Activity"} {teacher.classes.length ? "· " + teacher.classes.join(", ") : ""}</div>
        </div>
      </div>
      <div className="teacher-card-bottom">
        <ScoreRing value={overall} size={64} stroke={6} />
        <div>
          <Badge tone={evaluated ? st.tone : "terracotta"}>{evaluated ? st.label : "In Progress"}</Badge>
          <div className="teacher-card-score">{overall}<span>/100</span></div>
        </div>
      </div>
    </button>
  );
}

/* ============================== APP SHELL ================================ */

export default function App() {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [user, setUser] = useState(null);
  const [serverError, setServerError] = useState("");
  const [active, setActive] = useState("dashboard");
  const [mobileOpen, setMobileOpen] = useState(false);
  // Cross-page "unsaved changes" guard: an entry page with its own local
  // draft state (currently only the Syllabus row-wise Save page) can
  // register a {check, discard} pair here. Any attempt to navigate away —
  // sidebar nav, or a direct-navigation link from Incomplete Evaluations —
  // is routed through guardedSetActive below, which pauses on a confirm
  // step whenever check() reports unsaved drafts, instead of silently
  // discarding them. Pages that never register a guard are completely
  // unaffected (unsavedGuardRef.current stays null).
  const unsavedGuardRef = useRef(null);
  const [pendingNav, setPendingNav] = useState(null);
  function registerUnsavedGuard(guard) { unsavedGuardRef.current = guard; }
  function guardedSetActive(key) {
    if (key === active) return;
    if (unsavedGuardRef.current && unsavedGuardRef.current.check()) { setPendingNav(key); return; }
    setActive(key);
  }
  // Sign Out shares the exact same guard/confirmation as sidebar navigation
  // — it's just another way to "leave" a page with unsaved drafts. A
  // sentinel pendingNav value ("__logout__", never a real nav key) tells
  // confirmLeave to sign out instead of switching pages once the Coordinator
  // confirms Leave.
  const LOGOUT_SENTINEL = "__logout__";
  async function signOut() {
    if (BACKEND_MODE) {
      try { await backendRequest("/auth/logout", { method: "POST" }); } catch (error) { console.warn("Server sign-out failed", error); }
    }
    try { await firebaseSignOut(auth); } catch {}
    setUser(null);
    setActive("dashboard");
  }
  function confirmLeave() {
    if (unsavedGuardRef.current) unsavedGuardRef.current.discard();
    if (pendingNav === LOGOUT_SENTINEL) signOut();
    else setActive(pendingNav);
    setPendingNav(null);
  }
  function stayHere() { setPendingNav(null); }
  function guardedLogout() {
    if (unsavedGuardRef.current && unsavedGuardRef.current.check()) { setPendingNav(LOGOUT_SENTINEL); return; }
    signOut();
  }
  // Set only by the Incomplete Evaluations flow on the Coordinator Dashboard
  // to jump straight to a specific teacher/month (and tab, for Classroom) on
  // the corresponding entry page. Each entry page consumes and clears it;
  // it's otherwise always null and has no effect on normal navigation.
  const [navTarget, setNavTarget] = useState(null);
  const savePending = useRef(false);
  // True ONLY when saveData reports that every storage mechanism failed (e.g.
  // localStorage quota exceeded or blocked) — never on a successful save, and
  // it clears itself as soon as a later save succeeds. Nothing is deleted or
  // trimmed to free space; the data simply stays in memory and Retry re-saves
  // the CURRENT data.
  const [saveError, setSaveError] = useState(false);
  const [saveConflict, setSaveConflict] = useState(false);
  function attemptSave() {
    if (BACKEND_MODE && user?.role === "teacher") {
      setSaveError(false);
      setSaveConflict(false);
      return;
    }
    saveData(data).then(result => {
      setSaveError(!result.ok);
      setSaveConflict(result.code === "STATE_CONFLICT" || result.code === "STATE_VERSION_REQUIRED");
    });
  }
  useEffect(() => {
    let cancelled = false;
    async function initialize() {
      if (!BACKEND_MODE) {
        const localData = await loadData();
        if (!cancelled) { setData(localData); setLoading(false); }
        return;
      }
      try {
        const session = await backendRequest("/auth/session");
        if (session.authenticated) {
          const serverData = await backendRequest("/state");
          if (!cancelled) { setData(serverData); setUser(session.user); }
        } else if (!cancelled) setData(seedData());
      } catch (error) {
        if (!cancelled) { setData(seedData()); setServerError(error.message || "Couldn't reach the backend."); }
      } finally { if (!cancelled) setLoading(false); }
    }
    initialize();
    return () => { cancelled = true; };
  }, []);

  async function handleLogin(nextUser) {
    if (BACKEND_MODE) {
      const serverData = await backendRequest("/state");
      savePending.current = false;
      setData(serverData);
    }
    setSaveError(false);
    setServerError("");
    setUser(nextUser);
    setActive("dashboard");
  }

  // Native browser "unsaved changes" warning for refresh/tab-close/navigate
  // away via the browser itself — a custom in-app dialog can't intercept
  // those, but the browser's own confirm can, as long as it's only armed
  // while a real unsaved-changes guard (Syllabus, Daily Attendance, …) is
  // actually registered AND reports unsaved drafts right now. Modern
  // browsers display their own fixed wording regardless of what's set on
  // returnValue, so no custom message is attempted.
  useEffect(() => {
    function handleBeforeUnload(e) {
      if (unsavedGuardRef.current && unsavedGuardRef.current.check()) {
        e.preventDefault();
        e.returnValue = "";
      }
    }
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, []);

  useEffect(() => {
    if (!data || loading || !savePending.current) return;
    const t = setTimeout(() => {
      savePending.current = false;
      saveData(data).then(result => {
        setSaveError(!result.ok);
        setSaveConflict(result.code === "STATE_CONFLICT" || result.code === "STATE_VERSION_REQUIRED");
      });
    }, 250);
    return () => clearTimeout(t);
  }, [data]);

  function mutate(fn) {
    if (BACKEND_MODE && user?.role === "teacher") return;
    savePending.current = true;
    setData(prev => { const next = JSON.parse(JSON.stringify(prev)); fn(next); return next; });
  }
  function updateProfilePhoto(photo) {
    setUser(current => current ? { ...current, profilePhoto: photo } : current);
  }

  if (loading || !data) {
    return <div className="boot-screen"><div className="boot-mark">✦</div><div>Loading Pathway Excellence…</div></div>;
  }

  if (!user) {
    return <>
      <GlobalStyle />
      <LoginScreen data={data} serverError={serverError} onLogin={handleLogin} />
    </>;
  }

  return (
    <div className="app-shell">
      <GlobalStyle />
      <Sidebar role={user.role} active={active} setActive={guardedSetActive} user={user}
        onLogout={guardedLogout} mobileOpen={mobileOpen} setMobileOpen={setMobileOpen} />
      <main className="main-area">
        <Topbar title={pageHeadingFor(user.role, active)} lowered={active !== "dashboard" && active !== "settings"} onMenu={() => setMobileOpen(true)} />
        <div className="content">
          <RoutedPage role={user.role} active={active} user={user} data={data} mutate={mutate} setActive={guardedSetActive} navTarget={navTarget} setNavTarget={setNavTarget} registerUnsavedGuard={registerUnsavedGuard} onProfilePhotoChange={updateProfilePhoto} />
        </div>
      </main>
      <SaveErrorToast
        show={saveError}
        conflict={saveConflict}
        onRetry={attemptSave}
        onReload={() => {
          if (window.confirm("Reload the latest saved data? Unsaved edits on this page will be discarded.")) window.location.reload();
        }}
        onDismiss={() => { setSaveError(false); setSaveConflict(false); }}
      />
      {pendingNav && (
        <Modal title="Unsaved Changes" onClose={stayHere}>
          <p className="page-note">You have unsaved changes. Are you sure you want to leave?</p>
          <div className="modal-actions">
            <button className="btn btn-ghost" onClick={stayHere}>Stay</button>
            <button className="btn btn-primary" style={{ background: "var(--rose-deep)" }} onClick={confirmLeave}>Leave</button>
          </div>
        </Modal>
      )}
    </div>
  );
}

function RoutedPage({ role, active, user, data, mutate, setActive, navTarget, setNavTarget, registerUnsavedGuard, onProfilePhotoChange }) {
  const commonProps = { data, mutate, user, setActive, navTarget, setNavTarget, registerUnsavedGuard, onProfilePhotoChange };
  if (role === "principal") {
    switch (active) {
      case "dashboard": return <PrincipalDashboard {...commonProps} />;
      case "teachers": return <TeachersOverview {...commonProps} />;
      case "coordinatorManagement": return <CoordinatorManagementPage {...commonProps} />;
      case "attendance": return <PrincipalEntryMode key={active} navTarget={navTarget} overview={<AttendanceOverview {...commonProps} />} entry={<AttendanceEntryPage {...commonProps} />} />;
      case "syllabus": return <PrincipalEntryMode key={active} navTarget={navTarget} overview={<SyllabusOverview {...commonProps} />} entry={<SyllabusEntryPage {...commonProps} />} />;
      case "assessment": return <PrincipalEntryMode key={active} navTarget={navTarget} overview={<AssessmentOverview {...commonProps} />} entry={<AssessmentEntryPage {...commonProps} />} />;
      case "classroom": return <PrincipalEntryMode key={active} navTarget={navTarget} overview={<ClassroomOverview {...commonProps} />} entry={<ClassroomEntryPage {...commonProps} />} />;
      case "club": return <ClubOverview {...commonProps} />;
      case "reports": return <ReportsPage {...commonProps} />;
      case "auditLog": return <AuditLogPage {...commonProps} />;
      case "settings": return <SettingsPage {...commonProps} />;
      default: return null;
    }
  }
  if (role === "coordinator") {
    switch (active) {
      case "dashboard": return <CoordinatorDashboard {...commonProps} />;
      case "teacherManagement": return <TeacherManagementPage {...commonProps} />;
      case "attendance": return <AttendanceEntryPage {...commonProps} />;
      case "syllabus": return <SyllabusEntryPage {...commonProps} />;
      case "assessment": return <AssessmentEntryPage {...commonProps} />;
      case "classroom": return <ClassroomEntryPage {...commonProps} />;
      case "club": return <ClubEntryPage {...commonProps} />;
      case "leaderboard": return <LeaderboardRewardPage {...commonProps} />;
      case "reports": return <ReportsPage {...commonProps} />;
      case "auditLog": return <AuditLogPage {...commonProps} />;
      case "settings": return <SettingsPage {...commonProps} />;
      default: return null;
    }
  }
  if (role === "teacher") {
    const teacher = data.teachers.find(t => t.id === user.id);
    if (!teacher) return <EmptyState title="Account not found" body="Please contact your Coordinator." />;
    const tp = { data, mutate, teacher };
    switch (active) {
      case "dashboard": return <TeacherDashboard {...tp} />;
      case "profile": return <TeacherProfilePage {...tp} />;
      case "attendance": return <TeacherAttendancePage {...tp} />;
      case "syllabus": return <TeacherSyllabusPage {...tp} />;
      case "assessment": return <TeacherAssessmentPage {...tp} />;
      case "classroom": return <TeacherClassroomPage {...tp} />;
      case "club": return <TeacherClubPage {...tp} />;
      case "history": return <TeacherHistoryPage {...tp} />;
      case "leaderboard": return <TeacherLeaderboardPage {...tp} />;
      case "settings": return <SettingsPage data={data} mutate={mutate} user={{ ...user, role: "teacher", username: teacher.username }} onProfilePhotoChange={onProfilePhotoChange} />;
      default: return null;
    }
  }
  return null;
}

/* ============================ PRINCIPAL PAGES ============================= */

function PrincipalDashboard({ data, user, setActive }) {
  const [mk, setMk] = useState(currentMonthKey());
  const active = teachersForDashboardMonth(data.teachers, mk);
  const coordinators = (data.coordinators || []).filter(c => !c.deleted);
  const scored = active.map(t => ({ t, ...calcOverall(data.monthly?.[t.id]?.[mk], t, getMonthCriteria(data, mk), data, mk) }));
  // Teacher cards below reuse the existing Teacher Profile/Performance view
  // (same one TeachersOverview already opens) rather than a new page.
  const [openTeacherId, setOpenTeacherId] = useState(null);
  const openTeacher = openTeacherId ? data.teachers.find(t => t.id === openTeacherId) : null;
  // Average excludes not-yet-evaluated teachers from both the sum and the
  // count — an unentered evaluation must never drag the average down as if
  // it scored 0. Uses the same `evaluated` flag already shown by the
  // "Teachers Evaluated" stat right alongside this one.
  const evaluatedScored = scored.filter(s => s.evaluated);
  const avgScore = evaluatedScored.length ? round1(evaluatedScored.reduce((a, b) => a + b.overall, 0) / evaluatedScored.length) : 0;
  // Uses computeTop3 directly — the exact same eligibility filter AND dense
  // ranking the Leaderboard itself uses — rather than a separate sort+slice,
  // so tied scores can never disagree between the two: a teacher tied for
  // 1st here is tied for 1st on the Leaderboard too, and ties are never
  // silently cut off by a plain top-3 array slice.
  const top = computeTop3(data.teachers, data.monthly, mk, getMonthCriteria(data, mk), data);
  const daysCompleted = workingDaysCompleted(data, mk);
  const improvementUnlocked = daysCompleted >= IMPROVEMENT_MIN_WORKING_DAYS;
  const needsAttention = improvementUnlocked
    ? scored.filter(s => s.evaluated && s.overall < IMPROVEMENT_SCORE_THRESHOLD).sort((a, b) => a.overall - b.overall)
    : [];

  // Incomplete Evaluations — identical logic/data source to the Coordinator
  // Dashboard's version (getMissingEvalComponents), just viewed here for the
  // Principal. This is read-only: the Principal has no evaluation entry
  // pages, so missing items are shown as plain labels rather than the
  // Coordinator's clickable direct-navigation links.
  const [showIncomplete, setShowIncomplete] = useState(false);
  const incompleteList = active.map(t => ({
    teacherId: t.id,
    teacherName: t.name,
    missing: getMissingEvalComponents(data.monthly?.[t.id]?.[mk], t, getMonthCriteria(data, mk), data, mk),
  })).filter(x => x.missing.length > 0);

  const trend = useMemo(() => {
    const months = [shiftMonth(mk, -2), shiftMonth(mk, -1), mk];
    return months.map(m => {
      const monthTeachers = teachersForDashboardMonth(data.teachers, m);
      const list = monthTeachers.map(t => calcOverall(data.monthly?.[t.id]?.[m], t, getMonthCriteria(data, m), data, m)).filter(c => c.evaluated).map(c => c.overall);
      // A month with zero fully-evaluated teachers has no school average at
      // all — not a genuine 0 — so it's plotted as `null` (skipped, same as
      // an individual teacher's incomplete month) rather than a fake dip.
      return { month: monthLabel(m).split(" ")[0], score: list.length ? round1(list.reduce((a, b) => a + b, 0) / list.length) : null };
    });
  }, [mk, data]);

  return (
    <div className="page">
      <div className="hero-card">
        <div>
          <div className="hero-eyebrow">Welcome back, {user.name.split(" ")[0]} ✨</div>
          <h2>Here's how your school is performing this month.</h2>
        </div>
        <MonthNav mk={mk} setMk={setMk} />
      </div>

      <div className="stat-grid">
        {/* Only the CURRENT month should ever use today's live active/
            deactivated status. A past month must keep using its own
            month-specific active list (`active`, from teachersForMonth) —
            otherwise a teacher deactivated after that month ends would
            incorrectly vanish from that month's historical count. */}
        <StatCard label="Total Active Teachers" value={mk === currentMonthKey() ? active.filter(isTeacherActiveToday).length : active.length} icon="♡" />
        <StatCard label="Average School Performance" value={avgScore} decimals={1} suffix="%" icon="✦" />
        <StatCard label="Teachers Evaluated" value={scored.filter(s => s.evaluated).length} icon="✓" />
        {improvementUnlocked && <StatCard label="Need Attention" value={needsAttention.length} icon="◷" />}
        <button type="button" className="stat-card stat-card-clickable" onClick={() => setShowIncomplete(true)}>
          <div className="stat-icon">⏳</div>
          <div className="stat-value">{incompleteList.length}</div>
          <div className="stat-label">Incomplete Evaluations</div>
        </button>
      </div>

      <div className="card">
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, marginBottom: 14 }}>
          <h3 style={{ margin: 0 }}>Coordinators ({coordinators.length})</h3>
          <button type="button" className="btn btn-ghost" onClick={() => setActive("coordinatorManagement")}>Manage Coordinators</button>
        </div>
        {coordinators.length ? (
          <div className="table-card">
            <table>
              <thead><tr><th>Name</th><th>Username</th><th>Class Types</th><th>Status</th></tr></thead>
              <tbody>
                {coordinators.map(c => (
                  <tr key={c.id}>
                    <td>{c.name}</td>
                    <td>{c.username}</td>
                    <td>{c.classTypes?.length ? c.classTypes.join(", ") : "All Classes"}</td>
                    <td>{c.active ? <Badge tone="sage">Active</Badge> : <Badge tone="terracotta">Deactivated</Badge>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <EmptyState title="No coordinators" body="Add a Coordinator in Coordinator Management to see them here." />
        )}
      </div>

      {showIncomplete && (
        <Modal title="Incomplete Evaluations" onClose={() => setShowIncomplete(false)} wide>
          <p className="page-note" style={{ margin: "-4px 0 14px" }}>
            These teachers are missing one or more required evaluation entries for {monthLabel(mk)}. This means data entry is still pending — it does not reflect performance.
          </p>
          {incompleteList.length ? (
            <div className="table-card">
              <table>
                <thead><tr><th>Teacher</th><th>Missing Evaluation</th></tr></thead>
                <tbody>
                  {incompleteList.map(row => (
                    <tr key={row.teacherId}>
                      <td><TeacherIdentity teacher={data.teachers.find(t => t.id === row.teacherId)} name={row.teacherName} /></td>
                      <td>
                        <div className="missing-eval-pills">
                          {row.missing.map(c => (
                            <span key={c.key} className="missing-eval-pill missing-eval-pill-static">{c.label}{c.detail ? ` — ${c.detail.join(", ")}` : ""}</span>
                          ))}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <EmptyState title="All evaluations complete" body={`Every active teacher has full evaluation data entered for ${monthLabel(mk)}.`} />
          )}
        </Modal>
      )}

      <div className="two-col">
        <div className="card">
          <h3>Performance Trend</h3>
          <div style={{ width: "100%", height: 220 }}>
            <ResponsiveContainer>
              <LineChart data={trend}>
                <CartesianGrid strokeDasharray="3 3" stroke="var(--beige-deep)" />
                <XAxis dataKey="month" stroke="var(--charcoal-soft)" fontSize={12} />
                <YAxis domain={[0, 100]} stroke="var(--charcoal-soft)" fontSize={12} />
                <Tooltip contentStyle={{ background: "var(--cream)", border: "1px solid var(--beige-deep)", borderRadius: 12 }} />
                <Line type="monotone" dataKey="score" stroke="var(--terracotta)" strokeWidth={3} dot={{ r: 4 }} connectNulls />
              </LineChart>
            </ResponsiveContainer>
          </div>
        </div>
        <div className="card">
          <h3>Top Performing Teachers ✦</h3>
          <div className="mini-list mini-list-medals">
            {top.map(s => (
              <div className="mini-row" data-position={s.position} key={s.teacherId}>
                <span className="mini-rank">{POSITION_MEDAL[s.position]}</span>
                <span className="mini-name">{s.name}</span>
                <span className="mini-score">{s.score}</span>
              </div>
            ))}
            {!top.length && <EmptyState title="No data yet" body="Scores will appear once the Coordinator enters this month's evaluations." />}
          </div>
        </div>
      </div>

      {/* Reward / coupon: shown as a coupon ONLY when it has actually been
          published (data.reward[mk].released, set by the Coordinator's existing
          Publish Reward action). An unpublished one is never shown as published. */}
      <div className="reward-leaderboard-row">
        <div className="reward-col">
          {data.reward?.[mk]?.released ? (
            <RewardCoupon name={data.reward[mk].name} />
          ) : (
            <div className="card">
              <h3>🏆 Monthly Top Performer Reward</h3>
              <EmptyState title="Not yet published" body={`No reward has been published for ${monthLabel(mk)} yet.`} />
            </div>
          )}
        </div>
      </div>

      {improvementUnlocked && (
        <div className="card">
          <h3>Teachers Requiring Attention</h3>
          {needsAttention.length ? (
            <div className="mini-list">
              {needsAttention.map(s => (
                <div className="mini-row" key={s.t.id}>
                  <TeacherIdentity teacher={s.t} className="mini-name" />
                  <span className="mini-score" style={{ color: "var(--rose-deep)" }}>{s.overall}</span>
                </div>
              ))}
            </div>
          ) : <EmptyState title="All clear" body="No teacher is currently scoring below 50 this month." />}
        </div>
      )}

      <h3 className="section-title">Teacher Performance ✦</h3>
      <div className="card-grid">
        {active.map(t => <TeacherCard key={t.id} teacher={t} rec={data.monthly?.[t.id]?.[mk]} criteria={getMonthCriteria(data, mk)} data={data} mk={mk} onClick={() => setOpenTeacherId(t.id)} />)}
      </div>
      {openTeacher && <Modal title={<TeacherIdentity teacher={openTeacher} />} onClose={() => setOpenTeacherId(null)} wide><TeacherProfileView data={data} teacher={openTeacher} mkDefault={mk} /></Modal>}
    </div>
  );
}

function TeachersOverview({ data }) {
  const [mk, setMk] = useState(currentMonthKey());
  const [openId, setOpenId] = useState(null);
  const teacher = data.teachers.find(t => t.id === openId);
  return (
    <div className="page">
      <div className="page-head" style={{ justifyContent: "flex-end" }}><MonthNav mk={mk} setMk={setMk} /></div>
      <div className="card-grid">
        {teachersForMonth(data.teachers, mk).map(t => (
          <TeacherCard key={t.id} teacher={t} rec={data.monthly?.[t.id]?.[mk]} criteria={getMonthCriteria(data, mk)} data={data} mk={mk} onClick={() => setOpenId(t.id)} />
        ))}
      </div>
      {teacher && <Modal title={<TeacherIdentity teacher={teacher} />} onClose={() => setOpenId(null)} wide><TeacherProfileView data={data} teacher={teacher} mkDefault={mk} /></Modal>}
    </div>
  );
}

function TeacherProfileView({ data, teacher, mkDefault }) {
  const [mk, setMk] = useState(mkDefault || currentMonthKey());
  const monthEligible = isTeacherActiveInMonth(teacher, mk);
  const rec = data.monthly?.[teacher.id]?.[mk];
  const { overall, factors, evaluated } = calcOverall(rec, teacher, getMonthCriteria(data, mk), data, mk);
  const months = useMemo(() => {
    const set = new Set(Object.keys(data.monthly?.[teacher.id] || {}));
    [...set].forEach(m => { if (!isTeacherActiveInMonth(teacher, m)) set.delete(m); });
    if (isTeacherActiveInMonth(teacher, mk)) set.add(mk);
    return [...set].sort();
  }, [data, teacher, mk]);
  // Incomplete/in-progress months must not be plotted as a score at all —
  // not 0, not the partial number — so an unevaluated month's point is
  // `null`. The Line below uses `connectNulls`, so Recharts skips the null
  // point itself but still draws a continuous line straight from the last
  // evaluated month to the next one (e.g. September → November, October
  // omitted entirely) rather than leaving a visible gap in the line. The
  // month itself is never removed from `months`/the underlying record, only
  // left out of this chart's line.
  const journey = months.map(m => {
    const c = calcOverall(data.monthly?.[teacher.id]?.[m], teacher, getMonthCriteria(data, m), data, m);
    return { month: monthLabel(m).split(" ")[0] + " " + monthLabel(m).split(" ")[1].slice(2), score: c.evaluated ? c.overall : null };
  });

  return (
    <div className="profile-view">
      <div className="profile-head">
        <div>
          <div className="profile-name"><Avatar name={teacher.name} photo={teacher.profilePhoto} className="avatar-sm" /><span>{teacher.name}</span></div>
          <div className="profile-sub">{teacher.subjects.join(", ") || "Teacher"}</div>
          <div className="profile-classes">{teacher.classes.map(c => <Badge key={c} tone="lavender">{c}</Badge>)}</div>
        </div>
        <MonthNav mk={mk} setMk={setMk} />
      </div>
      {monthEligible ? <>
        <div className="profile-score-row">
          <ScoreRing value={overall} size={130} stroke={11} label={monthLabel(mk)} sub={evaluated ? undefined : "In Progress"} />
          <div className="factor-bars">
            <FactorBar label="Attendance & Punctuality" value={factors.attendance.score20} max={20} incomplete={!isFactorComplete(rec, teacher, "attendance", data, mk)} />
            <FactorBar label="Syllabus Completion" value={factors.syllabus.score25} max={25} incomplete={!isFactorComplete(rec, teacher, "syllabus", data, mk)} />
            <FactorBar label="Assessment & Evaluation" value={factors.assessment.score25} max={25} incomplete={!isFactorComplete(rec, teacher, "assessment", data, mk)} />
            <FactorBar label="Classroom Discipline & Management" value={factors.discipline.score25} max={25} incomplete={!isFactorComplete(rec, teacher, "discipline", data, mk)} />
            <FactorBar label="Responsibility & Initiative" value={factors.initiative.score5} max={5} incomplete={!isFactorComplete(rec, teacher, "initiative", data, mk)} />
          </div>
        </div>
        <h4>Monthly Journey</h4>
        <div style={{ width: "100%", height: 180 }}>
          <ResponsiveContainer>
            <LineChart data={journey}>
              <CartesianGrid strokeDasharray="3 3" stroke="var(--beige-deep)" />
              <XAxis dataKey="month" fontSize={12} stroke="var(--charcoal-soft)" />
              <YAxis domain={[0, 100]} fontSize={12} stroke="var(--charcoal-soft)" />
              <Tooltip contentStyle={{ background: "var(--cream)", border: "1px solid var(--beige-deep)", borderRadius: 12 }} />
              <Line type="monotone" dataKey="score" stroke="var(--sage)" strokeWidth={3} dot={{ r: 4 }} connectNulls />
            </LineChart>
          </ResponsiveContainer>
        </div>
      </> : <EmptyState title="Teacher not active this month" body="Records are only shown for months when this teacher was active." />}
    </div>
  );
}

function FactorBar({ label, value, max, incomplete }) {
  const pct = max ? (value / max) * 100 : 0;
  return (
    <div className={"factor-bar" + (incomplete ? " factor-bar-incomplete" : "")}>
      <div className="factor-bar-top">
        <span>{label}</span>
        {incomplete ? <span className="hint">Not Evaluated Yet</span> : <span>{value}/{max}</span>}
      </div>
      <div className="factor-bar-track">
        <div className={"factor-bar-fill" + (incomplete ? " factor-bar-fill-incomplete" : "")} style={{ width: (incomplete ? 0 : pct) + "%" }} />
      </div>
    </div>
  );
}

/* --------- Coordinator Management (Principal only) ---------
   Coordinator accounts (data.coordinators) are a completely separate list
   from Teacher accounts (data.teachers) — this page never touches
   data.teachers, or any attendance/evaluation/performance record, since
   nothing in the data model links a coordinator to those records. */
function CoordinatorManagementPage({ data, mutate, user }) {
  const [tab, setTab] = useState("active"); // "active" | "archived"
  const [editing, setEditing] = useState(null); // coordinator object or 'new'
  const [deleting, setDeleting] = useState(null);
  const [saved, flash] = useSavedFlash();
  const [query, setQuery] = useState("");

  const matchesQuery = c => c.name.toLowerCase().includes(query.toLowerCase());
  const activeList = data.coordinators.filter(c => !c.deleted && matchesQuery(c));
  const archivedList = data.coordinators.filter(c => c.deleted && matchesQuery(c));

  async function saveCoordinator(c) {
    const wasExisting = data.coordinators.some(x => x.id === c.id);
    const before = data.coordinators.find(x => x.id === c.id);
    const emailChanged = !wasExisting || (before && before.email?.trim().toLowerCase() !== c.email?.trim().toLowerCase());

    const nextData = JSON.parse(JSON.stringify(data));
    const idx = nextData.coordinators.findIndex(x => x.id === c.id);
    if (idx >= 0) nextData.coordinators[idx] = c; else nextData.coordinators.push(c);
    logAction(nextData, {
      actorName: user?.name, actorRole: user?.role,
      action: wasExisting ? `Coordinator edited — ${c.name}` : `Coordinator added — ${c.name}`,
      previousValue: wasExisting ? `${before.name} · ${before.username} · Classes: ${before.classTypes?.length ? before.classTypes.join(", ") : "None"}` : null,
      newValue: `${c.name} · ${c.username} · Classes: ${c.classTypes?.length ? c.classTypes.join(", ") : "None"}`,
    });

    // throwOnServerError: true so the actual server message (e.g. duplicate email) reaches the modal err state
    await storageWrite(JSON.stringify(nextData), { throwOnServerError: true });
    // Use mutate (the in-scope prop) to push the saved state into React — setData lives in App, not here
    mutate(d => {
      const idx = d.coordinators.findIndex(x => x.id === c.id);
      if (idx >= 0) d.coordinators[idx] = JSON.parse(JSON.stringify(c));
      else d.coordinators.push(JSON.parse(JSON.stringify(c)));
      d.auditLog = JSON.parse(JSON.stringify(nextData.auditLog));
    });
    flash();
    setEditing(null);

    if (c.email && emailChanged) {
      try {
        await sendPasswordResetEmail(auth, c.email.trim());
      } catch (err) {
        console.warn("Could not send password reset email automatically:", err);
      }
    }
  }
  function toggleActive(id) {
    mutate(d => {
      const c = d.coordinators.find(c => c.id === id);
      const before = c.active;
      c.active = !c.active;
      logAction(d, {
        actorName: user?.name, actorRole: user?.role,
        action: `Coordinator status — ${c.name}`,
        previousValue: before ? "Active" : "Deactivated",
        newValue: c.active ? "Active" : "Deactivated",
      });
    });
    flash();
  }
  // Soft delete only, exactly like Teacher deletion — the coordinator can no
  // longer log in, but nothing about them is erased, and no teacher,
  // attendance, evaluation, or performance record is touched (there is no
  // such link to touch).
  function confirmDelete() {
    mutate(d => {
      const c = d.coordinators.find(c => c.id === deleting.id);
      c.deleted = true;
      c.deletedDate = todayISO();
      logAction(d, {
        actorName: user?.name, actorRole: user?.role,
        action: `Coordinator deleted — ${c.name}`,
        previousValue: "Active in system",
        newValue: `Removed (${formatDateDisplay(c.deletedDate)})`,
      });
    });
    flash();
    setDeleting(null);
    setTab("active");
  }

  return (
    <div className="page">
      <div className="page-head" style={{ justifyContent: "flex-end" }}>
        <div className="page-head-actions">
          <input className="search-input" placeholder="Search coordinators…" value={query} onChange={e => setQuery(e.target.value)} />
          <button className="btn btn-primary" onClick={() => setEditing("new")}>+ Add Coordinator</button>
        </div>
      </div>

      <div className="role-tabs role-tabs-inline">
        <button className={"role-tab" + (tab === "active" ? " active" : "")} onClick={() => setTab("active")}>Active Coordinators</button>
        <button className={"role-tab" + (tab === "archived" ? " active" : "")} onClick={() => setTab("archived")}>Removed Coordinators{archivedList.length ? ` (${archivedList.length})` : ""}</button>
      </div>

      {tab === "active" ? (
        <div className="table-card">
          <table>
            <thead><tr><th>Name</th><th>Username</th><th>Class Types</th><th>Status</th><th></th></tr></thead>
            <tbody>
              {activeList.map(c => (
                <tr key={c.id}>
                  <td>{c.name}</td>
                  <td>{c.username}</td>
                  <td>
                    {c.classTypes && c.classTypes.length ? (
                      <div className="missing-eval-pills">
                        {c.classTypes.map(ct => <span key={ct} className="missing-eval-pill missing-eval-pill-static">{ct}</span>)}
                      </div>
                    ) : <span className="hint">All Classes</span>}
                  </td>
                  <td>{c.active ? <Badge tone="sage">Active</Badge> : <Badge tone="terracotta">Deactivated</Badge>}</td>
                  <td>
                    <div className="row-actions">
                      <button className="row-action-btn" onClick={() => setEditing(c)}>Edit</button>
                      <button className="row-action-btn" onClick={() => toggleActive(c.id)}>{c.active ? "Deactivate" : "Activate"}</button>
                      <button className="row-action-btn row-action-btn-danger" onClick={() => setDeleting(c)}>Delete</button>
                    </div>
                  </td>
                </tr>
              ))}
              {!activeList.length && <tr><td colSpan={5}><EmptyState title="No coordinators" body="Add a Coordinator to get started, or check the Removed Coordinators tab." /></td></tr>}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="table-card">
          <table>
            <thead><tr><th>Name</th><th>Username</th><th>Status</th></tr></thead>
            <tbody>
              {archivedList.map(c => (
                <tr key={c.id}>
                  <td>{c.name}</td>
                  <td>{c.username}</td>
                  <td><Badge tone="rose">Removed — {formatDateDisplay(c.deletedDate)}</Badge></td>
                </tr>
              ))}
              {!archivedList.length && <tr><td colSpan={3}><EmptyState title="No removed coordinators" body="Coordinators you delete will appear here." /></td></tr>}
            </tbody>
          </table>
        </div>
      )}

      {editing && <CoordinatorEditModal data={data} coordinator={editing === "new" ? null : editing} onClose={() => setEditing(null)} onSave={saveCoordinator} />}
      {deleting && (
        <Modal title="Delete Coordinator" onClose={() => setDeleting(null)}>
          <p style={{ margin: "0 0 14px", fontSize: 13.5, lineHeight: 1.6 }}>
            Delete <b>{deleting.name}</b>? They will no longer be able to log in.
          </p>
          <p style={{ margin: "0 0 14px", fontSize: 13.5, lineHeight: 1.6, color: "var(--charcoal-soft)" }}>
            This only removes their login account — all teacher, attendance, evaluation, and performance records remain completely unaffected.
          </p>
          <div className="modal-actions">
            <button className="btn btn-ghost" onClick={() => setDeleting(null)}>Cancel</button>
            <button className="btn btn-primary" style={{ background: "var(--rose-deep)" }} onClick={confirmDelete}>Delete Coordinator</button>
          </div>
        </Modal>
      )}
      <SavedToast show={saved} />
    </div>
  );
}

// Shared Email Address validation for Add/Edit Coordinator and Teacher.
// Required, must look like an email, and must be unique across ALL accounts
// (coordinators and teachers, including archived ones — an archived account
// still owns its address). Matching ignores case and surrounding spaces.
// `ownId` is the account being edited so it never clashes with itself.
// Returns an error message, or "" when valid. This only checks format and
// uniqueness — there is no email verification yet (that needs the backend).
function validateAccountEmail(data, email, ownId) {
  const e = (email || "").trim();
  if (!e) return "Email address is required.";
  if (!EMAIL_PATTERN.test(e)) return "Please enter a valid email address.";
  const key = e.toLowerCase();
  const allAccounts = [data.principal, ...(data.coordinators || []), ...(data.teachers || [])].filter(Boolean);
  const taken = allAccounts.some(a => a.id !== ownId && (a.email || "").trim().toLowerCase() === key);
  return taken ? "This email address is already registered to another account." : "";
}

function CoordinatorEditModal({ data, coordinator, onClose, onSave }) {
  const isNew = !coordinator;
  // An existing coordinator's password is deliberately NOT loaded into the
  // form: it is never shown, never prefilled and can't be retrieved here. On
  // save the stored value is re-attached untouched (see submit). New
  // coordinators get no password here at all — they set their own via Forgot
  // Password once the backend exists.
  const makeInitialForm = () => coordinator
    ? (({ password: _stored, ...rest }) => ({ ...rest, email: rest.email || "", classTypes: rest.classTypes || [] }))(coordinator)
    // password is never set here — the coordinator creates their own via Forgot Password (backend)
    : { id: uid("co"), name: "", username: "", email: "", password: "", active: true, deleted: false, deletedDate: null, classTypes: [] };
  const [form, setForm] = useState(makeInitialForm);
  // Snapshot of the values the form was loaded with, kept untouched for the
  // life of this modal, so hasUnsavedChanges below has something fixed to
  // compare the live, edited `form` against.
  const [originalForm] = useState(makeInitialForm);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  function toggleClassType(ct) {
    setForm(f => ({
      ...f,
      classTypes: f.classTypes.includes(ct) ? f.classTypes.filter(x => x !== ct) : [...f.classTypes, ct],
    }));
  }

  async function submit() {
    if (!form.name.trim()) return setErr("Coordinator name is required.");
    if (!form.username.trim()) return setErr("Username is required.");
    const emailErr = validateAccountEmail(data, form.email, form.id);
    if (emailErr) return setErr(emailErr);
    const clash = data.coordinators.find(c => c.username === form.username.trim() && c.id !== form.id);
    if (clash) return setErr("Username already exists. Please choose another username.");
    setBusy(true);
    setErr("");
    try {
      await onSave({ ...form, username: form.username.trim(), email: form.email.trim(), password: isNew ? "" : coordinator.password });
    } catch (saveErr) {
      setErr(saveErr.message || "Failed to save coordinator.");
      setBusy(false);
    }
  }

  // Same unsaved-changes guard as Teacher Edit — Escape, the ✕ button,
  // backdrop click, and Cancel all route through requestClose() instead of
  // calling onClose directly, so none of them can silently discard a
  // changed name/username/password/assigned-class-types edit.
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const hasUnsavedChanges = JSON.stringify(form) !== JSON.stringify(originalForm);
  function requestClose() {
    if (hasUnsavedChanges) { setConfirmDiscard(true); return; }
    onClose();
  }

  if (confirmDiscard) {
    return (
      <Modal title="Discard Unsaved Changes?" onClose={() => setConfirmDiscard(false)}>
        <p className="page-note">You have unsaved changes to this {isNew ? "new coordinator" : "coordinator"}. Closing now will discard them.</p>
        <div className="modal-actions">
          <button className="btn btn-ghost" onClick={() => setConfirmDiscard(false)}>Keep Editing</button>
          <button className="btn btn-primary" style={{ background: "var(--rose-deep)" }} onClick={onClose}>Discard Changes</button>
        </div>
      </Modal>
    );
  }

  return (
    <Modal title={isNew ? "Add Coordinator" : "Edit Coordinator"} onClose={requestClose}>
      <div className="form-grid" style={{ gridTemplateColumns: "1fr" }}>
        <label>Coordinator Name<input value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} placeholder="e.g. Pallavi Mitra" /></label>
        <label>Username<input value={form.username} onChange={e => setForm(f => ({ ...f, username: e.target.value }))} placeholder="e.g. pallavi.mitra" /></label>
        <label>Email Address<input type="email" autoComplete="off" value={form.email} onChange={e => setForm(f => ({ ...f, email: e.target.value }))} placeholder="e.g. pallavi@school.org" /></label>
      </div>
      <div className="chip-editor">
        <div className="chip-editor-label">Assigned Class Types <span className="hint">(default visibility for this Coordinator's dashboard &amp; entry lists — they can still access every teacher)</span></div>
        <div className="class-type-checkboxes">
          {CLASS_TYPES.map(ct => (
            <label key={ct} className="class-type-checkbox">
              <input type="checkbox" checked={form.classTypes.includes(ct)} onChange={() => toggleClassType(ct)} />
              {ct}
            </label>
          ))}
        </div>
        {!form.classTypes.length && <p className="hint" style={{ marginTop: 6, display: "block" }}>No class types selected — this Coordinator's default view will show all classes.</p>}
      </div>
      {err && <div className="form-error">{err}</div>}
      <div className="modal-actions">
        <button className="btn btn-ghost" onClick={requestClose} disabled={busy}>Cancel</button>
        <button className="btn btn-primary" onClick={submit} disabled={busy}>{busy ? "Saving…" : "Save Coordinator"}</button>
      </div>
    </Modal>
  );
}

function AttendanceOverview({ data }) {
  const [mk, setMk] = useState(currentMonthKey());
  return (
    <div className="page">
      <div className="page-head" style={{ justifyContent: "flex-end" }}><MonthNav mk={mk} setMk={setMk} /></div>
      <div className="table-card">
        <table>
          <thead><tr><th>Teacher</th><th>Days Logged</th><th>Attendance %</th><th>Points (of 20)</th></tr></thead>
          <tbody>
            {teachersForMonth(data.teachers, mk).map(t => {
              const att = data.monthly?.[t.id]?.[mk]?.attendance;
              const a = calcAttendance(att);
              // Days Logged counts each real entry once, excluding school
              // holidays and dates outside the teacher's employment window.
              // (Percentage/points stay exactly as calcAttendance defines them.)
              const daysLogged = Object.keys(att || {}).filter(d => !isHoliday(data.holidays, d) && teachersForDate([t], d).length).length;
              return <tr key={t.id}><td><TeacherIdentity teacher={t} /></td><td>{daysLogged}</td><td>{a.percentage ?? "—"}{a.percentage !== null ? "%" : ""}</td><td>{a.score20}</td></tr>;
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function SyllabusOverview({ data }) {
  const [mk, setMk] = useState(currentMonthKey());
  // Built from Teacher Management's current assignments via the same
  // reconcileAssignmentRows helper the Coordinator's entry page uses, so
  // every applicable class/subject row shows up here even when no data has
  // been entered yet — previously this read `rec.syllabus` directly, which
  // only ever contained rows the Coordinator had actually saved, so
  // not-yet-entered assignments were silently missing from the Principal's
  // view instead of showing as pending.
  const teacherRowGroups = teachersForMonth(data.teachers, mk).map(t => {
    const currentAssignments = t.assignments.length ? t.assignments : [{ id: "gen", class: "General", subject: t.subjects[0] || "Activity" }];
    const rows = reconcileAssignmentRows(data.monthly?.[t.id]?.[mk]?.syllabus, currentAssignments, "syl_", () => ({ planned: 0, completed: 0 })).visible;
    return { teacher: t, rows };
  });
  return (
    <div className="page">
      <div className="page-head" style={{ justifyContent: "flex-end" }}><MonthNav mk={mk} setMk={setMk} /></div>
      <div className="table-card">
        <table>
          <thead><tr><th>Teacher</th><th>Class · Subject</th><th>Planned</th><th>Completed</th><th>%</th></tr></thead>
          <tbody>
            {teacherRowGroups.flatMap(({ teacher: t, rows }) => rows.map(row => {
              const notEntered = row.planned === 0 && row.completed === 0;
              return (
                <tr key={row.id}>
                  <td><TeacherIdentity teacher={t} /></td><td>{row.class} · {row.subject}</td>
                  <td>{notEntered ? "—" : row.planned}</td>
                  <td>{notEntered ? "—" : row.completed}</td>
                  <td>{notEntered ? <span className="hint">Not Evaluated Yet</span> : `${round1(row.planned ? (row.completed / row.planned) * 100 : 0)}%`}</td>
                </tr>
              );
            }))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function AssessmentOverview({ data }) {
  const [mk, setMk] = useState(currentMonthKey());
  return (
    <div className="page">
      <div className="page-head" style={{ justifyContent: "flex-end" }}><MonthNav mk={mk} setMk={setMk} /></div>
      <div className="table-card">
        <table>
          <thead><tr><th>Teacher</th><th>Assessment Score</th><th>/25</th></tr></thead>
          <tbody>
            {teachersForMonth(data.teachers, mk).map(t => {
              const a = calcAssessment(data.monthly?.[t.id]?.[mk], t, getMonthCriteria(data, mk));
              return <tr key={t.id}><td><TeacherIdentity teacher={t} /></td><td>{a.percentage ?? "—"}{a.percentage !== null ? "%" : ""}</td><td>{a.score25}</td></tr>;
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function ClassroomOverview({ data }) {
  const [mk, setMk] = useState(currentMonthKey());
  return (
    <div className="page">
      <div className="page-head" style={{ justifyContent: "flex-end" }}><MonthNav mk={mk} setMk={setMk} /></div>
      <div className="table-card">
        <table>
          <thead><tr><th>Teacher</th><th>Avg Rating (/5)</th><th>Discipline (/25)</th><th>Initiative (/5)</th></tr></thead>
          <tbody>
            {teachersForMonth(data.teachers, mk).map(t => {
              const rec = data.monthly?.[t.id]?.[mk];
              const d = calcDiscipline(rec); const i = calcInitiative(rec);
              return <tr key={t.id}><td><TeacherIdentity teacher={t} /></td><td>{d.avgRating ?? "—"}</td><td>{d.score25}</td><td>{i.score5}</td></tr>;
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// Groups consecutive-by-teacher for subtle row banding only — never reorders
// the underlying data array, and preserves every row/action/filter.
function groupLogsByTeacher(logs) {
  const order = [];
  const byTeacher = new Map();
  logs.forEach(l => {
    if (!byTeacher.has(l.teacherId)) { byTeacher.set(l.teacherId, []); order.push(l.teacherId); }
    byTeacher.get(l.teacherId).push(l);
  });
  return order.map(teacherId => ({ teacherId, rows: byTeacher.get(teacherId) }));
}

function ClubOverview({ data }) {
  const [mk, setMk] = useState(currentMonthKey());
  const monthTeacherIds = new Set(teachersForMonth(data.teachers, mk).map(t => t.id));
  const logs = data.clubLog.filter(l => l.date.startsWith(mk) && monthTeacherIds.has(l.teacherId));
  const logGroups = useMemo(() => groupLogsByTeacher(logs), [logs]);
  return (
    <div className="page">
      <div className="page-head" style={{ justifyContent: "flex-end" }}><MonthNav mk={mk} setMk={setMk} /></div>
      <div className="table-card">
        <table>
          <thead><tr><th>Teacher</th><th>Activity</th><th>Date</th><th>Status</th><th>Remark</th></tr></thead>
          <tbody>
            {logGroups.flatMap(({ teacherId, rows }, gi) => rows.map((l, ri) => {
              const t = data.teachers.find(t => t.id === l.teacherId);
              return <tr key={l.id} className={(gi % 2 ? "teacher-group-alt " : "") + (ri === 0 ? "teacher-group-start" : "")}><td>{t ? <TeacherIdentity teacher={t} /> : "—"}</td><td>{l.activity}</td><td>{formatDateDisplay(l.date)}</td><td>{l.status === "conducted" ? <Badge tone="sage">✓ Conducted</Badge> : <Badge tone="rose">✕ Not Conducted</Badge>}</td><td>{l.remark || "—"}</td></tr>;
            }))}
            {!logs.length && <tr><td colSpan={5}><EmptyState title="No club activity logged" body="Nothing recorded for this month yet." /></td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/* ============================ COORDINATOR PAGES =========================== */

function CoordinatorDashboard({ data, mutate, user, setActive, setNavTarget }) {
  const mk = currentMonthKey();
  const assignedClassTypes = getCoordinatorClassTypes(data, user);
  // The Coordinator Dashboard is scoped by default to this Coordinator's
  // assigned class types (EY/RY/PY/IY) from Coordinator Management — every
  // stat below (Active Teachers, Evaluated, Pending, Average Performance,
  // factor chart, Teachers Requiring Improvement, Incomplete Evaluations)
  // derives from `active`, so scoping it once here scopes the whole
  // dashboard consistently. Unassigned Coordinators (classTypes: []) see the
  // full school, exactly as before. The Leaderboard/Reward section below
  // intentionally stays school-wide (computeTop3 reads data.teachers
  // directly, not `active`) since those are inherently whole-school concepts.
  const active = assignedClassTypes.length
    ? teachersForEntryMonth(data.teachers, mk).filter(t => teacherMatchesAnyClassType(t, assignedClassTypes))
    : teachersForEntryMonth(data.teachers, mk);
  const scored = active.map(t => calcOverall(data.monthly?.[t.id]?.[mk], t, getMonthCriteria(data, mk), data, mk));
  const evaluatedScored = scored.filter(s => s.evaluated);
  const evaluated = evaluatedScored.length;
  // Average excludes not-yet-evaluated teachers from both sum and count —
  // an unentered evaluation must never drag the average down as if it
  // scored 0.
  const avg = evaluatedScored.length ? round1(evaluatedScored.reduce((a, b) => a + b.overall, 0) / evaluatedScored.length) : 0;
  const daysCompleted = workingDaysCompleted(data, mk);
  const improvementUnlocked = daysCompleted >= IMPROVEMENT_MIN_WORKING_DAYS;
  const needsAttentionList = improvementUnlocked
    ? active.map((t, i) => ({ t, overall: scored[i].overall, evaluated: scored[i].evaluated })).filter(x => x.evaluated && x.overall < IMPROVEMENT_SCORE_THRESHOLD)
    : [];

  // Incomplete Evaluations — which required components are still missing
  // data entry, per teacher, for this month. Entirely separate from the
  // "Teachers Requiring Improvement" (performance) list above: a teacher can
  // be incomplete regardless of score, or complete with any score.
  const [showIncomplete, setShowIncomplete] = useState(false);
  const incompleteList = active.map((t, i) => ({
    teacherId: t.id,
    teacherName: t.name,
    missing: getMissingEvalComponents(data.monthly?.[t.id]?.[mk], t, getMonthCriteria(data, mk), data, mk, assignedClassTypes),
  })).filter(x => x.missing.length > 0);

  function goToMissingEntry(component, teacherId) {
    if (data.teachers.find(t => t.id === teacherId)?.deleted) return;
    setNavTarget({ page: component.page, teacherId, mk, tab: component.tab });
    setActive(component.page);
    setShowIncomplete(false);
  }

  const factorAvg = (key) => {
    // Only teachers who actually completed THIS factor for the month count
    // toward its average — a not-yet-entered factor must never be averaged
    // in as a 0.
    const vals = active.filter(t => isFactorComplete(data.monthly?.[t.id]?.[mk], t, key, data, mk)).map(t => {
      const f = calcOverall(data.monthly?.[t.id]?.[mk], t, getMonthCriteria(data, mk), data, mk).factors;
      if (key === "attendance") return f.attendance.score20 / 20 * 100;
      if (key === "syllabus") return f.syllabus.score25 / 25 * 100;
      if (key === "assessment") return f.assessment.score25 / 25 * 100;
      if (key === "discipline") return f.discipline.score25 / 25 * 100;
      if (key === "initiative") return f.initiative.score5 / 5 * 100;
    });
    return vals.length ? round1(vals.reduce((a, b) => a + b, 0) / vals.length) : 0;
  };
  const factorData = [
    { name: "Attendance", value: factorAvg("attendance") },
    { name: "Syllabus", value: factorAvg("syllabus") },
    { name: "Assessment", value: factorAvg("assessment") },
    { name: "Discipline", value: factorAvg("discipline") },
    { name: "Initiative", value: factorAvg("initiative") },
  ];

  const reward = data.reward?.[mk];
  const lb = data.leaderboard?.[mk];
  // Always recompute from the live monthly records — never read a frozen
  // snapshot — matching exactly how the Teacher Dashboard computes this.
  const liveTop3 = lb?.released ? computeTop3(data.teachers, data.monthly, mk, getMonthCriteria(data, mk), data) : [];

  return (
    <div className="page">
      <div className="hero-card">
        <div>
          <div className="hero-eyebrow">Welcome back, {user.name.split(" ")[0]} ✨</div>
          <h2>Let's keep this month's evaluations on track.</h2>
        </div>
        <div className="hero-badge">{monthLabel(mk)}</div>
      </div>

      <div className="stat-grid">
        <StatCard label="Active Teachers" value={active.filter(isTeacherActiveToday).length} icon="♡" />
        <StatCard label="Evaluated This Month" value={evaluated} icon="✓" />
        <StatCard label="Average Performance" value={avg} decimals={1} suffix="%" icon="✦" />
        <button type="button" className="stat-card stat-card-clickable" onClick={() => setShowIncomplete(true)}>
          <div className="stat-icon">⏳</div>
          <div className="stat-value">{incompleteList.length}</div>
          <div className="stat-label">Incomplete Evaluations</div>
        </button>
      </div>

      {showIncomplete && (
        <Modal title="Incomplete Evaluations" onClose={() => setShowIncomplete(false)} wide>
          <p className="page-note" style={{ margin: "-4px 0 14px" }}>
            These teachers are missing one or more required evaluation entries for {monthLabel(mk)}. This means data entry is still pending — it does not reflect performance. Click any item below to go straight to that entry, with the teacher and month already selected.
          </p>
          {incompleteList.length ? (
            <div className="table-card">
              <table>
                <thead><tr><th>Teacher</th><th>Missing Evaluation</th></tr></thead>
                <tbody>
                  {incompleteList.map(row => (
                    <tr key={row.teacherId}>
                      <td><TeacherIdentity teacher={data.teachers.find(t => t.id === row.teacherId)} name={row.teacherName} /></td>
                      <td>
                        <div className="missing-eval-pills">
                          {row.missing.map(c => (
                            <button key={c.key} className="missing-eval-pill" disabled={data.teachers.find(t => t.id === row.teacherId)?.deleted} onClick={() => goToMissingEntry(c, row.teacherId)} title={data.teachers.find(t => t.id === row.teacherId)?.deleted ? "Archived teacher — historical reporting only." : c.detail ? c.detail.join(", ") : undefined}>
                              {c.label}{c.detail ? ` — ${c.detail.join(", ")}` : ""}
                            </button>
                          ))}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <EmptyState title="All evaluations complete" body={`Every active teacher has full evaluation data entered for ${monthLabel(mk)}.`} />
          )}
        </Modal>
      )}

      {improvementUnlocked ? (
        <div className="two-col">
          <div className="card">
            <h3>Factor-wise Performance Overview</h3>
            <div className="factor-chart-wrap">
              <ResponsiveContainer>
                <BarChart data={factorData}>
                  <CartesianGrid strokeDasharray="3 3" stroke="var(--beige-deep)" />
                  <XAxis dataKey="name" fontSize={12} stroke="var(--charcoal-soft)" />
                  <YAxis domain={[0, 100]} fontSize={12} stroke="var(--charcoal-soft)" />
                  <Tooltip contentStyle={{ background: "var(--cream)", border: "1px solid var(--beige-deep)", borderRadius: 12 }} />
                  <Bar dataKey="value" radius={[8, 8, 0, 0]}>
                    {factorData.map((entry, index) => (
                      <Cell key={`cell-${index}`} fill={index % 2 === 0 ? "#670626" : "#BAD797"} />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            </div>
          </div>
          <div className="card">
            <h3>Teachers Requiring Improvement</h3>
            <div className="mini-list">
              {needsAttentionList.length === 0 && <EmptyState title="All good" body="No teacher below 50 this month." />}
              {needsAttentionList.map(x => (
                <div className="mini-row" key={x.t.id}><TeacherIdentity teacher={x.t} className="mini-name" /><span className="mini-score" style={{ color: "var(--rose-deep)" }}>{x.overall}</span></div>
              ))}
            </div>
          </div>
        </div>
      ) : (
        <div className="card">
          <h3>Factor-wise Performance Overview</h3>
          <div className="factor-chart-wrap">
            <ResponsiveContainer>
              <BarChart data={factorData}>
                <CartesianGrid strokeDasharray="3 3" stroke="var(--beige-deep)" />
                <XAxis dataKey="name" fontSize={12} stroke="var(--charcoal-soft)" />
                <YAxis domain={[0, 100]} fontSize={12} stroke="var(--charcoal-soft)" />
                <Tooltip contentStyle={{ background: "var(--cream)", border: "1px solid var(--beige-deep)", borderRadius: 12 }} />
                <Bar dataKey="value" radius={[8, 8, 0, 0]}>
                  {factorData.map((entry, index) => (
                    <Cell key={`cell-${index}`} fill={index % 2 === 0 ? "#670626" : "#BAD797"} />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
      )}

      <div className="reward-leaderboard-row">
        <div className="reward-col">
          {reward?.released ? (
            <RewardCoupon name={reward.name} />
          ) : (
            <div className="card">
              <h3>🏆 Monthly Top Performer Reward</h3>
              <EmptyState title="Not yet published" body="This month's reward hasn't been published to teachers yet. Publish it from Leaderboard & Reward." />
            </div>
          )}
        </div>
        <div className="leaderboard-col">
          <div className="card">
            <h3>🏆 This Month's Leaderboard</h3>
            {lb?.released ? (
              <div className="mini-list mini-list-medals">
                {liveTop3.map(s => <div className="mini-row" data-position={s.position} key={s.teacherId}><span className="mini-rank">{POSITION_MEDAL[s.position]}</span><span className="mini-name">{s.name}</span><span className="mini-score">{s.score}</span></div>)}
              </div>
            ) : (
              <EmptyState title="Not yet released" body="This month's leaderboard hasn't been released to teachers yet. Release it from Leaderboard & Reward." />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/* --------- Teacher Management --------- */

function TeacherManagementPage({ data, mutate, user }) {
  const [tab, setTab] = useState("active"); // "active" | "archived"
  const [editing, setEditing] = useState(null); // teacher object or 'new'
  const [deleting, setDeleting] = useState(null); // teacher pending delete confirmation
  const [saved, flash] = useSavedFlash();
  const [query, setQuery] = useState("");

  const matchesQuery = t => t.name.toLowerCase().includes(query.toLowerCase());
  const activeList = data.teachers.filter(t => !t.deleted && matchesQuery(t));
  const archivedList = data.teachers.filter(t => t.deleted && matchesQuery(t));

  async function saveTeacher(t) {
    const wasExisting = data.teachers.some(x => x.id === t.id);
    const before = data.teachers.find(x => x.id === t.id);
    const emailChanged = !wasExisting || (before && before.email?.trim().toLowerCase() !== t.email?.trim().toLowerCase());

    const nextData = JSON.parse(JSON.stringify(data));
    const idx = nextData.teachers.findIndex(x => x.id === t.id);
    if (idx >= 0) nextData.teachers[idx] = t; else nextData.teachers.push(t);
    logAction(nextData, {
      actorName: user?.name, actorRole: user?.role,
      action: wasExisting ? `Teacher edited — ${t.name}` : `Teacher added — ${t.name}`,
      previousValue: wasExisting ? `${before.name} · ${before.username} · ${before.subjects.join("/")} · ${before.classes.join("/")}` : null,
      newValue: `${t.name} · ${t.username} · ${t.subjects.join("/")} · ${t.classes.join("/")}`,
    });

    // throwOnServerError: true so the actual server message (e.g. duplicate email) reaches the modal err state
    await storageWrite(JSON.stringify(nextData), { throwOnServerError: true });
    // Use mutate (the in-scope prop) to push the saved state into React — setData lives in App, not here
    mutate(d => {
      const idx = d.teachers.findIndex(x => x.id === t.id);
      if (idx >= 0) d.teachers[idx] = JSON.parse(JSON.stringify(t));
      else d.teachers.push(JSON.parse(JSON.stringify(t)));
      d.auditLog = JSON.parse(JSON.stringify(nextData.auditLog));
    });
    flash();
    setEditing(null);

    if (t.email && emailChanged) {
      try {
        await sendPasswordResetEmail(auth, t.email.trim());
      } catch (err) {
        console.warn("Could not send password reset email automatically:", err);
      }
    }
  }
  function toggleActive(id) {
    mutate(d => {
      const t = d.teachers.find(t => t.id === id);
      const before = t.active !== false;
      t.active = !before;
      // Date-window field mirroring `deletedDate` — lets historical months up
      // to (and including) this date keep showing the teacher in reports,
      // while current/future months correctly stop. Reactivating clears it
      // so the teacher is unconditionally active again going forward.
      // Reactivating: remember the period the teacher was inactive so past
      // months' attendance completeness doesn't change retroactively.
      if (t.active && before === false && t.inactiveFrom && t.inactiveFrom < todayISO()) {
        t.inactiveGaps = [...(t.inactiveGaps || []), { from: t.inactiveFrom, to: todayISO() }];
      }
      t.inactiveFrom = t.active ? null : todayISO();
      logAction(d, {
        actorName: user?.name, actorRole: user?.role,
        action: `Teacher status — ${t.name}`,
        previousValue: before ? "Active" : "Deactivated",
        newValue: t.active ? "Active" : "Deactivated",
      });
    });
    flash();
  }
  // Soft delete only — historical attendance, scores, assignments, club
  // records, and leaderboard/reward history stay stored, but the teacher is
  // removed from all reports, competitions, and data-entry rosters.
  function confirmDelete() {
    mutate(d => {
      const t = d.teachers.find(t => t.id === deleting.id);
      t.deleted = true;
      t.deletedDate = todayISO();
      logAction(d, {
        actorName: user?.name, actorRole: user?.role,
        action: `Teacher deleted/archived — ${t.name}`,
        previousValue: "Active in system",
        newValue: `Archived (${formatDateDisplay(t.deletedDate)})`,
      });
    });
    flash();
    setDeleting(null);
    setTab("active");
  }

  return (
    <div className="page">
      <div className="page-head" style={{ justifyContent: "flex-end" }}>
        <div className="page-head-actions">
          <input className="search-input" placeholder="Search teachers…" value={query} onChange={e => setQuery(e.target.value)} />
          <button className="btn btn-primary" onClick={() => setEditing("new")}>+ Add Teacher</button>
        </div>
      </div>

      <div className="role-tabs role-tabs-inline">
        <button className={"role-tab" + (tab === "active" ? " active" : "")} onClick={() => setTab("active")}>Active Teachers</button>
        <button className={"role-tab" + (tab === "archived" ? " active" : "")} onClick={() => setTab("archived")}>Archived Teachers{archivedList.length ? ` (${archivedList.length})` : ""}</button>
      </div>

      {tab === "active" ? (
        <div className="table-card">
          <table>
            <thead><tr><th>Name</th><th>Subjects</th><th>Classes</th><th>Username</th><th>Joined</th><th>Status</th><th></th></tr></thead>
            <tbody>
              {activeList.map(t => (
                <tr key={t.id}>
                  <td><TeacherIdentity teacher={t} /></td>
                  <td>{t.subjects.join(", ") || "—"}</td>
                  <td>{t.classes.join(", ") || "—"}</td>
                  <td>{t.username}</td>
                  <td>{t.joinedDate ? formatDateDisplay(t.joinedDate) : "—"}</td>
                  <td>{t.active !== false ? <Badge tone="sage">Active</Badge> : <Badge tone="terracotta">Deactivated{t.inactiveFrom && t.inactiveFrom !== "1970-01-01" ? ` — ${formatDateDisplay(t.inactiveFrom)}` : ""}</Badge>}</td>
                  <td>
                    <div className="row-actions">
                      <button className="row-action-btn" onClick={() => setEditing(t)}>Edit</button>
                      <button className="row-action-btn" onClick={() => toggleActive(t.id)}>{t.active !== false ? "Deactivate" : "Activate"}</button>
                      <button className="row-action-btn row-action-btn-danger" onClick={() => setDeleting(t)}>Delete</button>
                    </div>
                  </td>
                </tr>
              ))}
              {!activeList.length && <tr><td colSpan={7}><EmptyState title="No active teachers" body="Add a teacher to get started, or check the Archived Teachers tab." /></td></tr>}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="table-card">
          <table>
            <thead><tr><th>Name</th><th>Subject(s)</th><th>Class(es)</th><th>Username</th><th>Joined</th><th>Status</th></tr></thead>
            <tbody>
              {archivedList.map(t => (
                <tr key={t.id}>
                  <td><TeacherIdentity teacher={t} /></td>
                  <td>{t.subjects.join(", ") || "—"}</td>
                  <td>{t.classes.join(", ") || "—"}</td>
                  <td>{t.username}</td>
                  <td>{t.joinedDate ? formatDateDisplay(t.joinedDate) : "—"}</td>
                  <td><Badge tone="rose">Deleted / Archived — {formatDateDisplay(t.deletedDate)}</Badge></td>
                </tr>
              ))}
              {!archivedList.length && <tr><td colSpan={6}><EmptyState title="No archived teachers" body="Teachers you delete will appear here, with their historical records preserved in Reports." /></td></tr>}
            </tbody>
          </table>
        </div>
      )}

      {editing && <TeacherEditModal data={data} teacher={editing === "new" ? null : editing} onClose={() => setEditing(null)} onSave={saveTeacher} />}
      {deleting && (
        <Modal title="Delete Teacher" onClose={() => setDeleting(null)}>
          <p style={{ margin: "0 0 14px", fontSize: 13.5, lineHeight: 1.6 }}>
            Delete <TeacherIdentity teacher={deleting} />? They will move to Archived Teachers and be removed from the active list, new attendance/syllabus/assessment/observation/club entries, dashboards, and leaderboards from today ({formatDateDisplay(todayISO())}) onward.
          </p>
          <p style={{ margin: "0 0 14px", fontSize: 13.5, lineHeight: 1.6, color: "var(--charcoal-soft)" }}>
            Their existing attendance, scores, factor-wise evaluations, remarks, assignments, club records, and leaderboard/reward history remain fully preserved and will still appear in historical reports for the period they were active.
          </p>
          <div className="modal-actions">
            <button className="btn btn-ghost" onClick={() => setDeleting(null)}>Cancel</button>
            <button className="btn btn-primary" style={{ background: "var(--rose-deep)" }} onClick={confirmDelete}>Delete Teacher</button>
          </div>
        </Modal>
      )}
      <SavedToast show={saved} />
    </div>
  );
}

function TeacherEditModal({ data, teacher, onClose, onSave }) {
  const isNew = !teacher;
  // An existing teacher's password is deliberately NOT loaded into the form —
  // never shown, never prefilled, not retrievable here. On save the stored
  // value is re-attached untouched (see submit). New teachers get no password
  // here at all — they set their own via Forgot Password once the backend exists.
  const makeInitialForm = () => teacher ? (({ password: _stored, ...rest }) => ({ ...JSON.parse(JSON.stringify(rest)), email: rest.email || "" }))(teacher) : {
    id: uid("tch"), name: "", username: "", email: "", password: "", // no password is ever set here — the teacher creates their own via the email/OTP flow (backend)
    active: true, role: "academic",
    subjects: [], classes: [], assignments: [], clubActivitiesAssigned: [],
    joinedDate: todayISO(), deleted: false, deletedDate: null, inactiveFrom: null,
  };
  const [form, setForm] = useState(makeInitialForm);
  // Snapshot of the values the form was loaded with, kept untouched for the
  // life of this modal, purely so hasUnsavedChanges below has something
  // fixed to compare the live, edited `form` against.
  const [originalForm] = useState(makeInitialForm);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [subjInput, setSubjInput] = useState("");
  const [classInput, setClassInput] = useState("");
  const [asgClass, setAsgClass] = useState(""); const [asgSubject, setAsgSubject] = useState("");

  function addChip(list, val, key) { if (!val.trim()) return; setForm(f => ({ ...f, [key]: [...f[key], val.trim()] })); }

  // Renaming a class (e.g. "PY1" -> "PY-1") in place, rather than removing
  // the old chip and adding a new one, is what keeps existing evaluation
  // records attached to it. Every Class-Subject Assignment is matched to its
  // stored Syllabus/Assessment rows by the ASSIGNMENT's own stable id (see
  // reconcileAssignmentRows), never by the class name text — so updating
  // `class` on the existing assignment objects in place, without touching
  // their `id`s, is enough: every row already keyed to that id keeps
  // resolving to it, now simply labeled with the new class name, with
  // nothing re-created and nothing orphaned. Only the text in `classes` and
  // each matching assignment's `class` field changes; nothing is deleted.
  const [editingClassIdx, setEditingClassIdx] = useState(null);
  const [editingClassVal, setEditingClassVal] = useState("");
  function startRenameClass(idx) { setEditingClassIdx(idx); setEditingClassVal(form.classes[idx]); }
  function cancelRenameClass() { setEditingClassIdx(null); }
  function commitRenameClass() {
    const idx = editingClassIdx;
    if (idx === null) return;
    const oldValue = form.classes[idx];
    const newValue = editingClassVal.trim();
    setEditingClassIdx(null);
    if (!newValue || newValue === oldValue) return; // cleared or unchanged — nothing to do
    if (form.classes.some((c, i) => i !== idx && c === newValue)) {
      // Renaming into a name that already exists would merge two distinct
      // classes' evaluation records together under one name — that's a
      // bigger, deliberate operation, not what a simple rename is for, so
      // this is left as a no-op rather than silently combining them.
      setErr(`"${newValue}" is already one of this teacher's classes — choose a different name, or remove the existing one first.`);
      return;
    }
    setForm(f => ({
      ...f,
      classes: f.classes.map((c, i) => i === idx ? newValue : c),
      assignments: f.assignments.map(a => a.class === oldValue ? { ...a, class: newValue } : a),
    }));
  }
  // Removing a class or subject chip automatically drops any Class-Subject
  // Assignment that referenced it — e.g. removing "PY1" from Classes also
  // removes "PY1 — Mathematics" and "PY1 — Science" below, with no extra
  // step needed. This only edits the in-progress form; existing historical
  // performance records already entered for that combination are untouched
  // (see reconcileAssignmentRows, which preserves them once this is saved).
  function removeChip(idx, key) {
    setForm(f => {
      const removedValue = f[key][idx];
      const nextList = f[key].filter((_, i) => i !== idx);
      let nextAssignments = f.assignments;
      if (key === "classes") nextAssignments = f.assignments.filter(a => a.class !== removedValue);
      else if (key === "subjects") nextAssignments = f.assignments.filter(a => a.subject !== removedValue);
      return { ...f, [key]: nextList, assignments: nextAssignments };
    });
  }

  async function submit() {
    if (!form.name.trim()) return setErr("Teacher name is required.");
    if (!form.username.trim()) return setErr("Username is required.");
    if (!form.joinedDate) return setErr("Joined date is required.");
    const emailErr = validateAccountEmail(data, form.email, form.id);
    if (emailErr) return setErr(emailErr);
    const clash = data.teachers.find(t => t.username === form.username.trim() && t.id !== form.id);
    if (clash) return setErr("Username already exists. Please choose another username.");
    // Every teacher must have at least one valid Class-Subject Assignment —
    // Syllabus and Assessment are entered per assignment, so a teacher with
    // none would have nothing to evaluate there. Required whether the
    // teacher is new or an existing one being edited down to zero.
    if (!form.assignments.length) return setErr("At least one Class-Subject Assignment is required. Add a Class and Subject above, then assign the combination before saving.");

    setBusy(true);
    setErr("");
    try {
      await onSave({ ...form, role: "academic", username: form.username.trim(), email: form.email.trim(), password: isNew ? "" : teacher.password });
    } catch (saveErr) {
      setErr(saveErr.message || "Failed to save teacher.");
      setBusy(false);
    }
  }

  // Closing with unsaved work — a field genuinely changed from what the
  // form loaded with, OR text typed into a chip input but never committed
  // via Enter/Add, OR a class rename mid-edit but not yet confirmed — must
  // never be silently discarded. Escape, the ✕ button, backdrop click, and
  // Cancel all route through requestClose() instead of calling onClose
  // directly, matching the exact pattern Manage Criteria already uses.
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const hasUnsavedChanges = JSON.stringify(form) !== JSON.stringify(originalForm)
    || subjInput.trim() !== "" || classInput.trim() !== ""
    || editingClassIdx !== null;
  function requestClose() {
    if (hasUnsavedChanges) { setConfirmDiscard(true); return; }
    onClose();
  }

  if (confirmDiscard) {
    return (
      <Modal title="Discard Unsaved Changes?" onClose={() => setConfirmDiscard(false)}>
        <p className="page-note">You have unsaved changes to this {isNew ? "new teacher" : "teacher"}. Closing now will discard them.</p>
        <div className="modal-actions">
          <button className="btn btn-ghost" onClick={() => setConfirmDiscard(false)}>Keep Editing</button>
          <button className="btn btn-primary" style={{ background: "var(--rose-deep)" }} onClick={onClose}>Discard Changes</button>
        </div>
      </Modal>
    );
  }

  return (
    <Modal title={isNew ? "Add Teacher" : <>Edit Teacher — <TeacherIdentity teacher={teacher} /></>} onClose={requestClose} wide>
      <div className="form-grid">
        <label>Teacher Name<input value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} placeholder="e.g. Ayesha Khan" /></label>
        <label>Username<input value={form.username} onChange={e => setForm(f => ({ ...f, username: e.target.value }))} placeholder="e.g. ayesha.khan" /></label>
        <label>Email Address<input type="email" autoComplete="off" value={form.email} onChange={e => setForm(f => ({ ...f, email: e.target.value }))} placeholder="e.g. ayesha@school.org" /></label>
        <label>Joined Date
          <input type="date" value={form.joinedDate || ""} onChange={e => setForm(f => ({ ...f, joinedDate: e.target.value }))} />
        </label>
      </div>
      <p className="hint" style={{ marginTop: -8, marginBottom: 6, display: "block" }}>The teacher will only appear in operations and reports from this date onward — earlier months stay unaffected.</p>

      <div className="chip-editor">
        <div className="chip-editor-label">Subject(s)</div>
        <div className="chip-row">
          {form.subjects.map((s, i) => <span className="chip" key={i}>{s}<button onClick={() => removeChip(i, "subjects")}>✕</button></span>)}
          <input value={subjInput} placeholder="Add subject + Enter" onChange={e => setSubjInput(e.target.value)}
            onKeyDown={e => { if (e.key === "Enter") { addChip(form.subjects, subjInput, "subjects"); setSubjInput(""); } }} />
          {/* Explicit Add action alongside Enter-to-commit: typed text that's
              never committed (Enter never pressed) used to simply vanish if
              the Coordinator closed the form instead — this button commits
              it the same way Enter does, and the modal's unsaved-changes
              guard below also now treats non-empty typed-but-uncommitted
              text here as something that would be lost on close. */}
          <button type="button" className="btn btn-ghost chip-add-btn" disabled={!subjInput.trim()} onClick={() => { addChip(form.subjects, subjInput, "subjects"); setSubjInput(""); }}>Add</button>
        </div>
      </div>
      <div className="chip-editor">
        <div className="chip-editor-label">Class(es) <span className="hint">(click a class name to rename it — existing records stay linked)</span></div>
        <div className="chip-row">
          {form.classes.map((c, i) => (
            <span className="chip" key={i}>
              {editingClassIdx === i ? (
                <input
                  className="chip-rename-input"
                  autoFocus
                  value={editingClassVal}
                  onChange={e => setEditingClassVal(e.target.value)}
                  onKeyDown={e => { if (e.key === "Enter") commitRenameClass(); else if (e.key === "Escape") cancelRenameClass(); }}
                  onBlur={commitRenameClass}
                />
              ) : (
                <span className="chip-label" onClick={() => startRenameClass(i)} title="Click to rename this class">{c}</span>
              )}
              <button onClick={() => removeChip(i, "classes")} aria-label={`Remove ${c}`}>✕</button>
            </span>
          ))}
          <input value={classInput} placeholder="Add class + Enter" onChange={e => setClassInput(e.target.value)}
            onKeyDown={e => { if (e.key === "Enter") { addChip(form.classes, classInput, "classes"); setClassInput(""); } }} />
          <button type="button" className="btn btn-ghost chip-add-btn" disabled={!classInput.trim()} onClick={() => { addChip(form.classes, classInput, "classes"); setClassInput(""); }}>Add</button>
        </div>
      </div>

      <div className="chip-editor">
          <div className="chip-editor-label">Class-Subject Assignments <span className="hint">(used in Syllabus &amp; Assessment — at least one required)</span></div>
          <div className="assignment-list">
            {form.assignments.map((a, i) => (
              <div className="assignment-row" key={a.id || i}>
                <span>{a.class} · {a.subject}</span>
                <button className="icon-btn" onClick={() => setForm(f => ({ ...f, assignments: f.assignments.filter((_, ix) => ix !== i) }))} aria-label={`Remove ${a.class} ${a.subject} assignment`}>✕</button>
              </div>
            ))}
            {!form.assignments.length && <p className="hint" style={{ margin: "4px 0 0" }}>No assignments yet — add a Class and Subject below, then click Add.</p>}
          </div>
          <div className="assignment-add">
            <select value={asgClass} onChange={e => setAsgClass(e.target.value)}><option value="">Class…</option>{form.classes.map(c => <option key={c}>{c}</option>)}</select>
            <select value={asgSubject} onChange={e => setAsgSubject(e.target.value)}><option value="">Subject…</option>{form.subjects.map(s => <option key={s}>{s}</option>)}</select>
            <button className="btn btn-ghost" type="button" onClick={() => { if (asgClass && asgSubject) { setForm(f => ({ ...f, assignments: [...f.assignments, { id: uid("asg"), class: asgClass, subject: asgSubject }] })); setAsgClass(""); setAsgSubject(""); } }}>Add</button>
          </div>
        </div>

      {err && <div className="form-error">{err}</div>}
      <div className="modal-actions">
        <button className="btn btn-ghost" onClick={requestClose} disabled={busy}>Cancel</button>
        <button className="btn btn-primary" onClick={submit} disabled={busy}>{busy ? "Saving…" : "Save Teacher"}</button>
      </div>
    </Modal>
  );
}

/* --------- Attendance --------- */

// Coordinator's "Attendance" sidebar entry. Adds an Attendance Overview /
// Daily Entry tab switch on top of the page — the sidebar itself still shows
// only the single "Attendance" item, unchanged.
function AttendanceEntryPage({ data, mutate, user, navTarget, setNavTarget, registerUnsavedGuard }) {
  const [tab, setTab] = useState("overview"); // "overview" | "daily"
  // Direct navigation from Incomplete Evaluations always targets the
  // teacher/month-based Overview tab (Daily Entry is date-first, not
  // teacher-first), so force that tab when such a target arrives.
  useEffect(() => {
    if (navTarget && navTarget.page === "attendance") setTab("overview");
  }, [navTarget]);
  // Switching FROM Daily Entry TO Overview conditionally-unmounts
  // DailyEntryPage below — its own app-level guard (registerUnsavedGuard)
  // only intercepts sidebar/Sign-Out navigation, not this in-page tab
  // switch, which would otherwise unmount it (and silently drop pending
  // selections) before any confirmation could run. DailyEntryPage reports
  // its {check, discard} guard here too (via reportUnsavedGuard, separate
  // from the app-level one) so this tab switch can be intercepted the same
  // way. Switching Overview → Daily Entry never loses anything, so only the
  // daily → overview direction is actually guarded.
  const dailyGuardRef = useRef(null);
  const [pendingTab, setPendingTab] = useState(null);
  function reportDailyGuard(guard) { dailyGuardRef.current = guard; }
  function guardedSetTab(next) {
    if (next === tab) return;
    if (tab === "daily" && dailyGuardRef.current && dailyGuardRef.current.check()) { setPendingTab(next); return; }
    setTab(next);
  }
  function confirmTabLeave() {
    if (dailyGuardRef.current) dailyGuardRef.current.discard();
    setTab(pendingTab);
    setPendingTab(null);
  }
  return (
    <div className="page">
      <div className="role-tabs role-tabs-inline">
        <button className={"role-tab" + (tab === "overview" ? " active" : "")} onClick={() => guardedSetTab("overview")}>Attendance Overview</button>
        <button className={"role-tab" + (tab === "daily" ? " active" : "")} onClick={() => guardedSetTab("daily")}>Daily Entry</button>
      </div>
      {tab === "overview" ? <AttendanceOverviewPage data={data} mutate={mutate} user={user} navTarget={navTarget} setNavTarget={setNavTarget} /> : <DailyEntryPage data={data} mutate={mutate} user={user} registerUnsavedGuard={registerUnsavedGuard} reportUnsavedGuard={reportDailyGuard} />}
      {pendingTab && (
        <Modal title="Unsaved Changes" onClose={() => setPendingTab(null)}>
          <p className="page-note">You have unsaved changes. Are you sure you want to leave?</p>
          <div className="modal-actions">
            <button className="btn btn-ghost" onClick={() => setPendingTab(null)}>Stay</button>
            <button className="btn btn-primary" style={{ background: "var(--rose-deep)" }} onClick={confirmTabLeave}>Leave</button>
          </div>
        </Modal>
      )}
    </div>
  );
}

// The original, unmodified Coordinator attendance interface — teacher/month
// picker, monthly calendar, attendance percentage & points. Only the
// function name changed (was AttendanceEntryPage); every line of logic,
// markup, and behavior below is identical to before.
function AttendanceOverviewPage({ data, mutate, user, navTarget, setNavTarget }) {
  const [teacherId, setTeacherId] = useState(teachersForEntryMonth(data.teachers, currentMonthKey())[0]?.id || "");
  const [mk, setMk] = useState(currentMonthKey());
  const [saved, flash] = useSavedFlash();
  const assignedClassTypes = getCoordinatorClassTypes(data, user);
  const [classFilter, setClassFilter] = useState(() => assignedClassTypes.length ? "assigned" : "all");
  // Keep the default in sync if the Principal changes this Coordinator's
  // assigned class types while they're on this page.
  useEffect(() => { setClassFilter(assignedClassTypes.length ? "assigned" : "all"); }, [assignedClassTypes.join(",")]);
  const monthTeachers = teachersForEntryMonth(data.teachers, mk);
  const filteredTeachers = monthTeachers.filter(t => classFilter === "assigned" ? teacherMatchesAnyClassType(t, assignedClassTypes) : teacherMatchesClassType(t, classFilter));
  // If the currently-selected teacher no longer belongs to the filtered
  // list (the class filter changed, or this is a new month with a
  // different roster), fall back to the first teacher who DOES match.
  // When NO teacher matches at all, the selection is cleared outright
  // (never left pointing at the previous, now out-of-scope teacher) so the
  // empty state below shows instead of a stale teacher's attendance.
  useEffect(() => {
    if (filteredTeachers.find(t => t.id === teacherId)) return;
    setTeacherId(filteredTeachers.length ? filteredTeachers[0].id : "");
  }, [mk, data, classFilter]);
  // Direct navigation from Incomplete Evaluations: jump to the target
  // teacher/month (switching to "All Classes" so the target teacher is
  // guaranteed visible regardless of assigned scope), then clear so it
  // doesn't re-fire on normal navigation.
  useEffect(() => {
    if (navTarget && navTarget.page === "attendance") {
      setMk(navTarget.mk);
      setClassFilter("all");
      setTeacherId(navTarget.teacherId);
      setNavTarget(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [navTarget]);
  const teacher = data.teachers.find(t => t.id === teacherId);
  const rec = data.monthly?.[teacherId]?.[mk];
  const attendance = rec?.attendance || {};
  const stats = calcAttendance(attendance);
  const dim = daysInMonth(mk);

  function setStatus(dateStr, code) {
    if (isDayLocked(dateStr)) return;
    const prevCode = data.monthly?.[teacherId]?.[mk]?.attendance?.[dateStr] || null;
    mutate(d => {
      if (!d.monthly[teacherId]) d.monthly[teacherId] = {};
      if (!d.monthly[teacherId][mk]) d.monthly[teacherId][mk] = emptyRecord();
      if (code === null) delete d.monthly[teacherId][mk].attendance[dateStr];
      else d.monthly[teacherId][mk].attendance[dateStr] = code;
      logAction(d, {
        actorName: user?.name, actorRole: user?.role,
        action: `Attendance — ${teacher?.name || "Teacher"} (${formatDateDisplay(dateStr)})`,
        previousValue: prevCode ? ATT_MAP[prevCode]?.label : "No Entry",
        newValue: code ? ATT_MAP[code]?.label : "No Entry",
      });
    });
    flash();
  }

  // A day is off-limits for new entries once it falls outside the teacher's
  // active window — before they joined, on/after the date they were
  // deleted, or on/after the date they were deactivated — even though the
  // month itself may still be partly valid. Also off-limits once it's a
  // future date: Daily Entry already blocks entering attendance ahead of
  // time (see DailyEntryPage below), and this calendar reads/writes the
  // exact same attendance record, so without this check a Coordinator could
  // open this picker on a not-yet-happened day and mark it anyway.
  function isDayLocked(dateStr) {
    if (teacherEntryDateEligibilityError(teacher, dateStr)) return true;
    if (dateStr > todayISO()) return true;
    if (isHoliday(data.holidays, dateStr)) return true; // school-wide holiday — not a per-teacher entry
    return false;
  }

  const [pickerDate, setPickerDate] = useState(null);

  return (
    <div className="page">
      <div className="page-head" style={{ justifyContent: "flex-end" }}>
        <div className="page-head-actions">
          <ClassTypeFilter value={classFilter} onChange={setClassFilter} assignedTypes={assignedClassTypes} />
          <TeacherPickerBar teachers={filteredTeachers} teacherId={teacherId} setTeacherId={setTeacherId} mk={mk} setMk={setMk} />
        </div>
      </div>

      {!filteredTeachers.length ? (
        <EmptyState title="No teachers match this filter" body="No teacher matches the current class filter for this month. Choose a different class filter, or a different month, to see attendance." />
      ) : <>
      <div className="two-col">
        <div className="card"><div className="mini-stat"><div className="mini-stat-value">{stats.percentage ?? "—"}{stats.percentage !== null ? "%" : ""}</div><div className="mini-stat-label">Attendance Percentage</div></div></div>
        <div className="card"><div className="mini-stat"><div className="mini-stat-value">{stats.score20}/20</div><div className="mini-stat-label">Attendance Points (of 20)</div></div></div>
      </div>

      <div className="card">
        <h3>{monthLabel(mk)} — {teacher && <TeacherIdentity teacher={teacher} />}</h3>
        {teacher?.deleted && <p className="page-note">This teacher was removed on {formatDateDisplay(teacher.deletedDate)}. Days on or after that date are locked; earlier records are preserved.</p>}
        {!teacher?.deleted && effectiveInactiveFrom(teacher) && (
          <p className="page-note">
            This teacher was deactivated{effectiveInactiveFrom(teacher) !== "1970-01-01" ? ` on ${formatDateDisplay(effectiveInactiveFrom(teacher))}` : ""}. Days on or after that date are locked; earlier records remain preserved and editable.
          </p>
        )}
        <div className="legend">
          {ATTENDANCE_STATUSES.map(s => <span key={s.code} className="legend-item">{s.emoji} {s.label} ({s.points > 0 ? "+" : ""}{s.points})</span>)}
        </div>
        <div className="calendar-grid">
          <CalendarHeadCells mk={mk} />
          {Array.from({ length: dim }, (_, i) => i + 1).map(day => {
            const dateStr = mk + "-" + String(day).padStart(2, "0");
            const code = attendance[dateStr];
            const st = code ? ATT_MAP[code] : null;
            const locked = isDayLocked(dateStr);
            const dayIsHoliday = isHoliday(data.holidays, dateStr);
            return (
              <button key={day} className={"cal-tile" + (locked ? " cal-tile-locked" : "") + (dayIsHoliday ? " cal-tile-holiday" : "")} style={{ background: dayIsHoliday ? undefined : st ? st.color + "33" : undefined, borderColor: dayIsHoliday ? undefined : st ? st.color : undefined }}
                onClick={() => { if (!locked) setPickerDate(dateStr); }} disabled={locked} title={dayIsHoliday ? (isSunday(dateStr) ? "Sunday — Holiday" : "School Holiday") : locked ? "Outside this teacher's active period" : undefined}>
                <span className="cal-day">{day}</span>
                <span className="cal-emoji">{dayIsHoliday ? "🏖️" : st ? st.emoji : "·"}</span>
              </button>
            );
          })}
        </div>
      </div>
      </>}
      {pickerDate && (
        <Modal title={`Mark attendance — ${formatDateDisplay(pickerDate)}`} onClose={() => setPickerDate(null)}>
          <div className="status-picker">
            {ATTENDANCE_STATUSES.map(s => (
              <button key={s.code} className="status-option" onClick={() => { setStatus(pickerDate, s.code); setPickerDate(null); }}>
                <span>{s.emoji}</span> {s.label} <span className="status-pts">{s.points > 0 ? "+" : ""}{s.points}</span>
              </button>
            ))}
            <button className="status-option status-clear" onClick={() => { setStatus(pickerDate, null); setPickerDate(null); }}>Clear entry (not scheduled)</button>
          </div>
        </Modal>
      )}
      <SavedToast show={saved} />
    </div>
  );
}

/* --------- Daily Entry (Attendance) ---------
   Fast, date-first attendance entry. Reads and writes the exact same
   d.monthly[teacherId][monthKey].attendance[dateStr] value that Attendance
   Overview's monthly calendar reads and writes — there is no separate
   attendance store or separate scoring path. Any entry made here shows up
   immediately in that teacher's monthly calendar (and vice versa), because
   both views share one underlying record. */
function DailyEntryPage({ data, mutate, user, registerUnsavedGuard, reportUnsavedGuard }) {
  const [date, setDate] = useState(todayISO());
  const [dateError, setDateError] = useState("");
  const [saved, flash] = useSavedFlash();
  // Holds a zero-arg function to run once the Coordinator confirms "Leave"
  // on the unsaved-changes prompt below — mirrors Syllabus's own
  // pendingAction pattern. Null whenever no confirmation is pending.
  const [pendingAction, setPendingAction] = useState(null);
  // The Coordinator can enter attendance for today or any earlier date, but
  // never a future one. Enforced both here (so a bypassed/typed-in future
  // date is rejected rather than silently accepted) and again in saveAll
  // below (so it can't be submitted even if this check were somehow
  // skipped) — the date picker's own `max` attribute is only the first line
  // of defense, not the only one. No Sunday/non-working-day logic is added;
  // this only blocks dates that haven't happened yet. Clearing the picker
  // (an empty string) is simply ignored — the active date is left exactly
  // as it was rather than being set to an invalid empty value.
  function changeDate(value) {
    if (!value) return;
    if (value > todayISO()) { setDateError("Attendance cannot be entered for a future date."); return; }
    if (isSunday(value)) { setDateError("Attendance cannot be entered for Sundays."); return; }
    setDateError("");
    if (hasUnsaved) { setPendingAction(() => () => setDate(value)); return; }
    setDate(value);
  }
  const assignedClassTypes = getCoordinatorClassTypes(data, user);
  const [classFilter, setClassFilter] = useState(() => assignedClassTypes.length ? "assigned" : "all");
  useEffect(() => { setClassFilter(assignedClassTypes.length ? "assigned" : "all"); }, [assignedClassTypes.join(",")]);
  const mk = date.slice(0, 7);
  const dayTeachers = teachersForEntryDate(data.teachers, date);
  // Purely a display narrowing for dividing entry work by class type —
  // pending-selection seeding and saving below still cover every applicable
  // teacher for the date, filtered or not, so nothing already entered for a
  // teacher outside the current filter is ever lost or skipped.
  const filteredDayTeachers = dayTeachers.filter(t => classFilter === "assigned" ? teacherMatchesAnyClassType(t, assignedClassTypes) : teacherMatchesClassType(t, classFilter));

  // School-wide holiday for the selected date — a single shared record
  // (data.holidays), never a per-teacher attendance entry. Once marked, the
  // normal per-teacher attendance controls below are replaced with a plain
  // "School Holiday" notice for every teacher on this date, and saving
  // attendance for it is refused (see saveAll).
  const holiday = isHoliday(data.holidays, date);
  const [confirmHoliday, setConfirmHoliday] = useState(false);
  const [confirmUnholiday, setConfirmUnholiday] = useState(false);
  const holidayConflicts = holiday ? [] : teachersWithAttendanceOn(data, date);

  function markHoliday() {
    if (holidayConflicts.length) return; // blocked — see the conflict notice in the confirm dialog
    mutate(d => {
      if (!Array.isArray(d.holidays)) d.holidays = [];
      if (!d.holidays.includes(date)) d.holidays.push(date);
      logAction(d, {
        actorName: user?.name, actorRole: user?.role,
        action: `School Holiday marked — ${formatDateDisplay(date)}`,
        previousValue: "Regular day",
        newValue: "School Holiday",
      });
    });
    setConfirmHoliday(false);
    flash();
  }
  function unmarkHoliday() {
    mutate(d => {
      d.holidays = (d.holidays || []).filter(h => h !== date);
      logAction(d, {
        actorName: user?.name, actorRole: user?.role,
        action: `School Holiday unmarked — ${formatDateDisplay(date)}`,
        previousValue: "School Holiday",
        newValue: "Regular day",
      });
    });
    setConfirmUnholiday(false);
    flash();
  }

  // Pending selections for the selected date, seeded from whatever is
  // already saved for that date so previously-entered days show their
  // existing status and can be corrected. Re-seeded whenever the date changes.
  const [pending, setPending] = useState({});
  // The last-seeded (i.e. already-saved) selections for the current date —
  // used purely to detect unsaved edits (pending diverging from this), never
  // read for display. Kept in a ref so comparing against it doesn't need its
  // own render/effect cycle.
  const seedRef = useRef({});
  useEffect(() => {
    const seed = {};
    teachersForEntryDate(data.teachers, date).forEach(t => {
      seed[t.id] = data.monthly?.[t.id]?.[date.slice(0, 7)]?.attendance?.[date] || null;
    });
    seedRef.current = seed;
    setPending(seed);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [date]);

  // True whenever the Coordinator has made a status selection (or change,
  // including Mark All Present) for the current date that hasn't been
  // committed via Save Attendance yet — i.e. `pending` has drifted from the
  // last-saved `seedRef` snapshot for this date.
  const hasUnsaved = Object.keys(pending).some(id => (pending[id] || null) !== (seedRef.current[id] || null));
  function discardPending() {
    setPending(seedRef.current);
  }
  // Changing the class filter mid-edit gets the same Stay/Leave
  // confirmation as changing the date, reusing the same pendingAction
  // mechanism — the class filter is purely a display narrowing (nothing in
  // `pending` is actually lost by switching it), but the Coordinator still
  // gets the same explicit confirmation before continuing, per the existing
  // unsaved-changes guard pattern used everywhere else in this app.
  function guardedSetClassFilter(newFilter) {
    if (newFilter === classFilter) return;
    if (hasUnsaved) { setPendingAction(() => () => setClassFilter(newFilter)); return; }
    setClassFilter(newFilter);
  }
  // Registers with the app-level navigation guard so switching sidebar
  // pages, a direct-navigation link, or Sign Out while a pending attendance
  // selection hasn't been saved also gets the same Stay/Leave confirmation
  // instead of silently discarding it.
  useEffect(() => {
    const guard = { check: () => hasUnsaved, discard: discardPending };
    if (registerUnsavedGuard) registerUnsavedGuard(guard);
    if (reportUnsavedGuard) reportUnsavedGuard(guard);
    return () => {
      if (registerUnsavedGuard) registerUnsavedGuard(null);
      if (reportUnsavedGuard) reportUnsavedGuard(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasUnsaved, date]);

  function choose(teacherId, code) {
    setPending(p => ({ ...p, [teacherId]: code }));
  }

  // Fills every applicable teacher's status to "present" in the local pending
  // selections only — exactly the same as clicking each status button by
  // hand. This never touches data/mutate, so nothing is saved until the
  // Coordinator reviews the list (and makes any individual corrections) and
  // then clicks Save Attendance below.
  function markAllPresent() {
    setPending(p => {
      const next = { ...p };
      filteredDayTeachers.forEach(t => { next[t.id] = "present"; });
      return next;
    });
  }

  // Saves every pending selection for this date across all listed teachers
  // in one go, writing straight into the same monthly attendance record used
  // by Attendance Overview — so the two views can never fall out of sync.
  function saveAll() {
    if (date > todayISO()) { setDateError("Attendance cannot be entered for a future date."); return; }
    if (isHoliday(data.holidays, date)) { setDateError(isSunday(date) ? "Sunday — Holiday: attendance cannot be entered for Sundays." : "This date is marked as a School Holiday — attendance cannot be entered for it."); return; }
    mutate(d => {
      dayTeachers.forEach(t => {
        if (!(t.id in pending)) return;
        const code = pending[t.id];
        const prevCode = d.monthly?.[t.id]?.[mk]?.attendance?.[date] || null;
        if (!d.monthly[t.id]) d.monthly[t.id] = {};
        if (!d.monthly[t.id][mk]) d.monthly[t.id][mk] = emptyRecord();
        if (!code) delete d.monthly[t.id][mk].attendance[date];
        else d.monthly[t.id][mk].attendance[date] = code;
        if (prevCode !== code) {
          logAction(d, {
            actorName: user?.name, actorRole: user?.role,
            action: `Attendance (Daily Entry) — ${t.name} (${formatDateDisplay(date)})`,
            previousValue: prevCode ? ATT_MAP[prevCode]?.label : "No Entry",
            newValue: code ? ATT_MAP[code]?.label : "No Entry",
          });
        }
      });
    });
    // The just-saved selections become the new "committed" baseline, so the
    // unsaved-changes guard (and the native beforeunload warning) clears
    // immediately rather than continuing to think there's a pending edit.
    seedRef.current = pending;
    flash();
  }

  const enteredCount = Object.values(pending).filter(Boolean).length;

  return (
    <div className="page">
      <div className="card">
        <h3>Select Date</h3>
        <div className="picker-bar">
          <input type="date" className="date-input" max={todayISO()} value={date} onChange={e => changeDate(e.target.value)} />
          <ClassTypeFilter value={classFilter} onChange={guardedSetClassFilter} assignedTypes={assignedClassTypes} />
          <span className="daily-entry-summary">{monthLabel(mk)} · {enteredCount} of {filteredDayTeachers.length} teacher{filteredDayTeachers.length === 1 ? "" : "s"} marked</span>
          {isSunday(date) ? null : holiday ? (
            <button className="btn btn-ghost" onClick={() => setConfirmUnholiday(true)}>Unmark School Holiday</button>
          ) : (
            <button className="btn btn-ghost" onClick={() => setConfirmHoliday(true)}>Mark School Holiday</button>
          )}
        </div>
        {holiday && <p className="page-note">{isSunday(date) ? `${formatDateDisplay(date)} — Sunday — Holiday. Sundays are automatic school holidays and are excluded from attendance.` : `${formatDateDisplay(date)} is marked as a School Holiday — it applies to every teacher and is excluded from attendance scoring.`}</p>}
        {dateError && <div className="row-error" style={{ maxWidth: "none", marginTop: 8 }}>{dateError}</div>}
      </div>

      {holiday ? (
        <div className="card">
          <h3>{formatDateDisplay(date)}</h3>
          {isSunday(date)
            ? <EmptyState title="Sunday — Holiday" body="Sundays are automatic school holidays, so no attendance is entered or required for any teacher. Any record already saved for this date is kept as it is." />
            : <EmptyState title="School Holiday" body="No attendance is entered for a school-wide holiday — this applies to every teacher automatically. Use Unmark School Holiday above if this was marked by mistake." />}
        </div>
      ) : (
      <div className="card">
        <h3>Mark Attendance — {formatDateDisplay(date)}</h3>
        <div className="legend">
          {ATTENDANCE_STATUSES.map(s => <span key={s.code} className="legend-item">{s.emoji} {s.label} ({s.points > 0 ? "+" : ""}{s.points})</span>)}
        </div>
        {filteredDayTeachers.length > 0 && (
          <div className="mark-all-row">
            <button className="btn btn-primary" onClick={markAllPresent}>🟢 Mark All Present</button>
            <span className="hint">Fills every teacher below as Present — review and adjust individually, then Save.</span>
          </div>
        )}
        <div className="daily-entry-list">
          {filteredDayTeachers.map(t => {
            const code = pending[t.id];
            const st = code ? ATT_MAP[code] : null;
            return (
              <div className="daily-entry-row" key={t.id}>
                <div className="daily-entry-teacher">
                  <TeacherIdentity teacher={t} className="daily-entry-teacher-name" />
                  <span className="daily-entry-teacher-sub">{t.subjects.join(", ") || "Activity"}</span>
                </div>
                {/* Narrow screens: one compact, touch-friendly dropdown with all
                    seven statuses (plus No Entry) replaces the crowded button
                    row — same choose() handler, same statuses and scoring. The
                    desktop button row below is unchanged; CSS shows exactly one
                    of the two depending on screen width. */}
                <select className="daily-status-select" value={code || ""} aria-label={`Attendance status for ${t.name}`}
                  style={st ? { borderColor: st.color, background: st.color + "22" } : undefined}
                  onChange={e => choose(t.id, e.target.value || null)}>
                  <option value="">No Entry</option>
                  {ATTENDANCE_STATUSES.map(s => <option key={s.code} value={s.code}>{s.emoji} {s.label} ({s.points > 0 ? "+" : ""}{s.points})</option>)}
                </select>
                <div className="daily-entry-status-row">
                  {!st && <span className="daily-entry-noentry">No Entry</span>}
                  {ATTENDANCE_STATUSES.map(s => (
                    <button
                      key={s.code}
                      className={"daily-status-btn" + (code === s.code ? " selected" : "")}
                      onClick={() => choose(t.id, s.code)}
                      title={`${s.label} (${s.points > 0 ? "+" : ""}${s.points})`}
                    >
                      <span>{s.emoji}</span>{s.label}
                    </button>
                  ))}
                  {code && <button className="daily-status-btn clear-btn" onClick={() => choose(t.id, null)}>Clear</button>}
                </div>
              </div>
            );
          })}
          {!filteredDayTeachers.length && <EmptyState title="No teachers active on this date" body={classFilter === "all" ? "No teacher was active and eligible for attendance on the selected date." : classFilter === "assigned" ? "No teacher in your assigned class types was active and eligible for attendance on the selected date." : `No ${classFilter} teacher was active and eligible for attendance on the selected date.`} />}
        </div>
        {dayTeachers.length > 0 && (
          <div className="modal-actions" style={{ marginTop: 16 }}>
            <button className="btn btn-primary" onClick={saveAll}>Save Attendance for {formatDateDisplay(date)}</button>
          </div>
        )}
      </div>
      )}
      {confirmHoliday && (
        <Modal title="Mark School Holiday?" onClose={() => setConfirmHoliday(false)}>
          {holidayConflicts.length ? (
            <>
              <p className="page-note">
                {holidayConflicts.length} teacher{holidayConflicts.length === 1 ? "" : "s"} already {holidayConflicts.length === 1 ? "has" : "have"} an attendance entry saved for {formatDateDisplay(date)}:
              </p>
              <div className="teacher-identities-inline">{holidayConflicts.map(t => <TeacherIdentity key={t.id} teacher={t} />)}</div>
              <p className="page-note">Clear {holidayConflicts.length === 1 ? "that entry" : "those entries"} first (in Attendance Overview or by clearing it here), then mark the holiday — existing attendance is never overwritten automatically.</p>
              <div className="modal-actions">
                <button className="btn btn-primary" onClick={() => setConfirmHoliday(false)}>Okay</button>
              </div>
            </>
          ) : (
            <>
              <p className="page-note">Mark {formatDateDisplay(date)} as a School Holiday for every teacher? Normal attendance entry for this date will be disabled for everyone, and it will be excluded from attendance scoring.</p>
              <div className="modal-actions">
                <button className="btn btn-ghost" onClick={() => setConfirmHoliday(false)}>Cancel</button>
                <button className="btn btn-primary" onClick={markHoliday}>Mark Holiday</button>
              </div>
            </>
          )}
        </Modal>
      )}
      {confirmUnholiday && (
        <Modal title="Unmark School Holiday?" onClose={() => setConfirmUnholiday(false)}>
          <p className="page-note">Remove the School Holiday mark from {formatDateDisplay(date)}? Normal per-teacher attendance entry will be available for this date again.</p>
          <div className="modal-actions">
            <button className="btn btn-ghost" onClick={() => setConfirmUnholiday(false)}>Cancel</button>
            <button className="btn btn-primary" style={{ background: "var(--rose-deep)" }} onClick={unmarkHoliday}>Unmark Holiday</button>
          </div>
        </Modal>
      )}
      {pendingAction && (
        <Modal title="Unsaved Changes" onClose={() => setPendingAction(null)}>
          <p className="page-note">You have unsaved changes. Are you sure you want to leave?</p>
          <div className="modal-actions">
            <button className="btn btn-ghost" onClick={() => setPendingAction(null)}>Stay</button>
            <button className="btn btn-primary" style={{ background: "var(--rose-deep)" }}
              onClick={() => { const run = pendingAction; setPendingAction(null); discardPending(); run(); }}>Leave</button>
          </div>
        </Modal>
      )}
      <SavedToast show={saved} />
    </div>
  );
}

/* --------- Syllabus Entry (bulk grid) --------- */

function SyllabusEntryPage({ data, mutate, user, navTarget, setNavTarget, registerUnsavedGuard }) {
  const [mk, setMk] = useState(currentMonthKey());
  const [saved, flash] = useSavedFlash();
  const assignedClassTypes = getCoordinatorClassTypes(data, user);
  const [classFilter, setClassFilter] = useState(() => assignedClassTypes.length ? "assigned" : "all");
  useEffect(() => { setClassFilter(assignedClassTypes.length ? "assigned" : "all"); }, [assignedClassTypes.join(",")]);
  // Row-wise local-draft editing: typing into a Planned/Completed field only
  // updates this in-memory `draft` map (keyed by `${teacherId}::${rowId}`) —
  // it does NOT call `mutate()` and does NOT touch `data.monthly` on every
  // keystroke. The row's real saved values (`r.planned`/`r.completed`, read
  // from `data` via `ensureRows`) are only written to when the Coordinator
  // explicitly presses that row's own Save button. This is what lets each
  // row carry its own independent Save control and "Saved ✓"/unsaved state,
  // and it's why the completeness checks below (isSyllabusFullyEntered etc.)
  // keep working unchanged: they only ever see committed data, never drafts.
  const [draft, setDraft] = useState({});
  // Inline validation message per row key (non-negative numbers; Completed
  // Units may never exceed Planned Units). Invalid rows cannot be saved.
  const [rowErrors, setRowErrors] = useState({});
  const [entryDates, setEntryDates] = useState({});
  // Rows that were just saved — shows a transient "Saved ✓" per row, cleared
  // as soon as that row is edited again or after a short timeout.
  const [savedRows, setSavedRows] = useState({});
  const savedTimers = useRef({});
  // Holds a zero-arg function to run if the Coordinator confirms "Leave"
  // on the unsaved-changes prompt below — set by guardedSetMk/guardedSetFilter
  // when there's a pending draft and the Coordinator tries to change month
  // or filter. Null whenever no confirmation is pending.
  const [pendingAction, setPendingAction] = useState(null);
  const hasUnsaved = Object.keys(draft).length > 0;
  function discardDrafts() {
    setDraft({}); setRowErrors({}); setSavedRows({});
    Object.values(savedTimers.current).forEach(clearTimeout);
    savedTimers.current = {};
  }
  function guardedSetMk(newMk) {
    if (hasUnsaved) { setPendingAction(() => () => setMk(newMk)); return; }
    setMk(newMk);
  }
  function guardedSetClassFilter(newFilter) {
    if (hasUnsaved) { setPendingAction(() => () => setClassFilter(newFilter)); return; }
    setClassFilter(newFilter);
  }
  // Registers this page's unsaved-draft state with the app-level navigation
  // guard (App.jsx's guardedSetActive) so switching to a different sidebar
  // page, or a direct-navigation link from Incomplete Evaluations, while a
  // row is mid-edit also gets the same Stay/Leave confirmation — instead of
  // silently discarding the draft the moment the page unmounts.
  useEffect(() => {
    if (!registerUnsavedGuard) return;
    registerUnsavedGuard({ check: () => hasUnsaved, discard: discardDrafts });
    return () => registerUnsavedGuard(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasUnsaved]);
  useEffect(() => {
    setRowErrors({}); setDraft({}); setSavedRows({});
    Object.values(savedTimers.current).forEach(clearTimeout);
    savedTimers.current = {};
  }, [mk]);

  // This page shows every teacher in one bulk table rather than a per-teacher
  // picker, so direct navigation from Incomplete Evaluations can't "select"
  // a teacher the way other entry pages do — instead it selects the right
  // month and briefly scrolls to / highlights that teacher's row(s).
  const [highlightTeacherId, setHighlightTeacherId] = useState(null);
  useEffect(() => {
    if (navTarget && navTarget.page === "syllabus") {
      setMk(navTarget.mk);
      setClassFilter("all");
      setHighlightTeacherId(navTarget.teacherId);
      setNavTarget(null);
      setTimeout(() => {
        document.getElementById(`syllabus-row-${navTarget.teacherId}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
      }, 60);
      setTimeout(() => setHighlightTeacherId(null), 4000);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [navTarget]);

  // Backs the new searchable "Find Teacher" dropdown — reuses the exact
  // same scroll/highlight mechanism as the direct-navigation effect above,
  // just triggered manually instead of by an incoming navTarget. Never
  // changes the selected month.
  function jumpToTeacher(teacherId) {
    setClassFilter("all");
    setHighlightTeacherId(teacherId);
    setTimeout(() => {
      document.getElementById(`syllabus-row-${teacherId}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 60);
    setTimeout(() => setHighlightTeacherId(null), 4000);
  }

  function ensureRows(teacher) {
    const existing = data.monthly?.[teacher.id]?.[mk]?.syllabus;
    const currentAssignments = teacher.assignments.length ? teacher.assignments : [{ id: "gen", class: "General", subject: teacher.subjects[0] || "Activity" }];
    return reconcileAssignmentRows(existing, currentAssignments, "syl_", () => ({ planned: 0, completed: 0 })).visible;
  }

  // Typing only updates the local draft for this one row — validated inline,
  // never written to `data` until that row's own Save button is pressed.
  function handleFieldChange(teacherId, row, field, rawValue) {
    const key = teacherId + "::" + row.id;
    const existing = draft[key] || { planned: row.planned, completed: row.completed };
    const merged = { ...existing, [field]: rawValue };
    const plannedNum = Number(merged.planned);
    const completedNum = Number(merged.completed);
    const blank = merged.planned === "" || merged.completed === "";
    const notANumber = !Number.isFinite(plannedNum) || !Number.isFinite(completedNum);
    // Planned/Completed Units are whole units of curriculum — never partial
    // (2.5 units, 3.5 units) — so both must be integers, not just numbers.
    const notInteger = !notANumber && (!Number.isInteger(plannedNum) || !Number.isInteger(completedNum));
    let errMsg = null;
    if (blank || notANumber) errMsg = "Enter valid non-negative numbers.";
    else if (notInteger) errMsg = "Planned and Completed Units must be whole numbers (no decimals).";
    else if (plannedNum < 0 || completedNum < 0) errMsg = "Values cannot be negative.";
    else if (completedNum > plannedNum) errMsg = `Completed Units cannot exceed Planned Units (${plannedNum}).`;
    setDraft(d => ({ ...d, [key]: merged }));
    setRowErrors(e => { const n = { ...e }; if (errMsg) n[key] = errMsg; else delete n[key]; return n; });
    // Editing again after a save makes the row dirty/unsaved once more.
    setSavedRows(s => { if (!(key in s)) return s; const n = { ...s }; delete n[key]; return n; });
  }

  // Same advance-entry restriction as Assessment/Attendance: a teacher's
  // syllabus progress for a month that hasn't started yet can't genuinely
  // exist, so entry is blocked for a strictly future month (current and
  // historical months stay fully editable; MonthNav itself still allows
  // browsing to a future month to preview it).
  const isFutureMonth = mk > currentMonthKey();

  // Commits exactly one row to the real data structure — this is the ONLY
  // place this page writes to `data.monthly[...].syllabus`, and it happens
  // once per explicit Save click, never per keystroke.
  function handleSaveRow(teacherId, row, teacherName, entryDate) {
    if (isFutureMonth) return; // validated on save, not just via the disabled Save button below
    const key = teacherId + "::" + row.id;
    const d = draft[key];
    if (!d || rowErrors[key]) return; // nothing pending, or invalid — Save stays disabled for these anyway
    const teacher = data.teachers.find(t => t.id === teacherId);
    if (monthlyEntryDateError(mk, teacher, entryDate)) return;
    // Integer enforcement happens here too, not just in the input's inline
    // validation above — this is the actual save path, and a value must
    // never persist as a non-integer even if the UI check were bypassed.
    const plannedNum = Math.max(0, Math.trunc(Number(d.planned) || 0));
    const completedNum = Math.max(0, Math.trunc(Number(d.completed) || 0));
    if (!Number.isInteger(Number(d.planned)) || !Number.isInteger(Number(d.completed))) return;
    if (completedNum > plannedNum) return;
    const beforePlanned = row.planned, beforeCompleted = row.completed;
    const changed = beforePlanned !== plannedNum || beforeCompleted !== completedNum || row.entryDate !== entryDate;
    mutate(dd => {
      if (!dd.monthly[teacherId]) dd.monthly[teacherId] = {};
      if (!dd.monthly[teacherId][mk]) dd.monthly[teacherId][mk] = emptyRecord();
      const draftTeacher = dd.teachers.find(t => t.id === teacherId);
      const currentAssignments = draftTeacher.assignments.length ? draftTeacher.assignments : [{ id: "gen", class: "General", subject: draftTeacher.subjects[0] || "Activity" }];
      const { visible, orphaned } = reconcileAssignmentRows(dd.monthly[teacherId][mk].syllabus, currentAssignments, "syl_", () => ({ planned: 0, completed: 0 }));
      const liveRow = visible.find(r => r.id === row.id);
      if (liveRow) { liveRow.planned = plannedNum; liveRow.completed = completedNum; liveRow.entryDate = entryDate; }
      // Persist the edited current-assignment rows PLUS any orphaned rows
      // untouched — a removed assignment's historical data is never
      // dropped from storage, it just never appears in `visible` again.
      dd.monthly[teacherId][mk].syllabus = [...visible, ...orphaned];
      // One audit entry per Save click, and only when the values actually
      // changed — clicking Save again with nothing pending is prevented by
      // the disabled state above, so this never double-logs.
      if (changed) {
        logAction(dd, {
          actorName: user?.name, actorRole: user?.role,
          action: `Syllabus — ${teacherName} · ${row.class} · ${row.subject} (${formatDateDisplay(entryDate)})`,
          previousValue: `Planned ${beforePlanned}, Completed ${beforeCompleted}`,
          newValue: `Planned ${plannedNum}, Completed ${completedNum}`,
        });
      }
    });
    setDraft(dr => { const n = { ...dr }; delete n[key]; return n; });
    setRowErrors(e => { if (!(key in e)) return e; const n = { ...e }; delete n[key]; return n; });
    setSavedRows(s => ({ ...s, [key]: true }));
    if (savedTimers.current[key]) clearTimeout(savedTimers.current[key]);
    savedTimers.current[key] = setTimeout(() => {
      setSavedRows(s => { if (!(key in s)) return s; const n = { ...s }; delete n[key]; return n; });
    }, 2500);
    flash();
  }

  const teacherRowGroups = teachersForEntryMonth(data.teachers, mk).map(t => ({
    teacher: t,
    rows: ensureRows(t).filter(r => rowMatchesClassFilter(r.class, classFilter, assignedClassTypes)),
  })).filter(g => g.rows.length > 0);

  return (
    <div className="page">
      <div className="page-head" style={{ justifyContent: "flex-end" }}>
        <div className="page-head-actions">
          <SearchableTeacherSelect teachers={teachersForEntryMonth(data.teachers, mk)} value={null} onChange={jumpToTeacher} placeholder="Find teacher…" />
          <ClassTypeFilter value={classFilter} onChange={guardedSetClassFilter} assignedTypes={assignedClassTypes} />
          <MonthNav mk={mk} setMk={guardedSetMk} />
        </div>
      </div>
      {isFutureMonth && <p className="hint">{monthLabel(mk)} hasn't started yet — syllabus entry opens once the month begins.</p>}
      {pendingAction && (
        <Modal title="Unsaved Changes" onClose={() => setPendingAction(null)}>
          <p className="page-note">You have unsaved changes. Are you sure you want to leave?</p>
          <div className="modal-actions">
            <button className="btn btn-ghost" onClick={() => setPendingAction(null)}>Stay</button>
            <button className="btn btn-primary" style={{ background: "var(--rose-deep)" }}
              onClick={() => { const run = pendingAction; setPendingAction(null); discardDrafts(); run(); }}>Leave</button>
          </div>
        </Modal>
      )}
      <div className="table-card table-card-sticky">
        <table>
          <thead><tr><th>Teacher</th><th>Class</th><th>Subject</th><th>Planned Units</th><th>Completed Units</th><th>Entry Date</th><th>Score</th><th>Save</th></tr></thead>
          <tbody>
            {teacherRowGroups.flatMap(({ teacher: t, rows }, gi) => {
              return rows.map((r, i) => {
                const key = t.id + "::" + r.id;
                const d = draft[key];
                const plannedVal = d && d.planned !== undefined ? d.planned : r.planned;
                const completedVal = d && d.completed !== undefined ? d.completed : r.completed;
                const err = rowErrors[key];
                const isSaved = !!savedRows[key];
                const isDirty = !!d;
                const dateKey = `${mk}::${key}`;
                const entryDate = entryDates[dateKey] || defaultDateForMonthlyRecord(mk, t, r.entryDate);
                const dateError = monthlyEntryDateError(mk, t, entryDate);
                const dateBounds = teacherEntryDateBoundsForMonth(mk, t);
                const hasEligibleDate = dateBounds.min <= dateBounds.max;
                const inactiveFrom = !t.deleted ? effectiveInactiveFrom(t) : null;
                return (
                  // Only the first row of a multi-class teacher's group carries
                  // the `syllabus-row-<teacherId>` id (used by direct
                  // navigation's scrollIntoView) — every row previously
                  // carried this exact same id, which is invalid duplicate-ID
                  // HTML for any teacher with more than one class/subject row.
                  // Matches the identical fix already in place on the
                  // Assessment entry page (`assessment-row-${t.id}`, i===0).
                  <tr key={r.id} id={i === 0 ? `syllabus-row-${t.id}` : undefined} className={(gi % 2 ? "teacher-group-alt " : "") + (i === 0 ? "teacher-group-start " : "") + (highlightTeacherId === t.id ? "row-highlighted" : "")}>
                    <td>
                      <TeacherIdentity teacher={t} />
                      {inactiveFrom && inactiveFrom !== "1970-01-01" && <div className="hint">Deactivated {formatDateDisplay(inactiveFrom)}</div>}
                    </td><td>{r.class}</td><td>{r.subject}</td>
                    <td><input type="number" min="0" step="1" className="num-input" value={plannedVal}
                      disabled={isFutureMonth || !hasEligibleDate}
                      onChange={e => handleFieldChange(t.id, r, "planned", e.target.value)} /></td>
                    <td>
                      <input type="number" min="0" step="1" className="num-input" value={completedVal}
                        disabled={isFutureMonth || !hasEligibleDate}
                        onChange={e => handleFieldChange(t.id, r, "completed", e.target.value)} />
                      {err && <div className="row-error">{err}</div>}
                    </td>
                    <td>
                      <input type="date" aria-label={`Syllabus entry date for ${t.name} · ${r.class} · ${r.subject}`}
                        min={dateBounds.min} max={dateBounds.max} value={entryDate}
                        disabled={isFutureMonth || !hasEligibleDate}
                        onChange={e => setEntryDates(dates => ({ ...dates, [dateKey]: e.target.value }))} />
                      {dateError && <div className="row-error">{dateError}</div>}
                    </td>
                    <td>{r.planned === 0 && r.completed === 0 ? <span className="hint">Not Evaluated Yet</span> : `${round1(r.planned ? (r.completed / r.planned) * 100 : 0)}%`}</td>
                    <td>
                      <button type="button" className="btn btn-ghost" disabled={!isDirty || !!err || !!dateError || isFutureMonth}
                        title={isFutureMonth ? "Syllabus can't be entered in advance for a future month." : undefined}
                        onClick={() => handleSaveRow(t.id, r, t.name, entryDate)}>Save</button>
                      {isSaved && !isDirty && <span className="hint"> Saved ✓</span>}
                    </td>
                  </tr>
                );
              });
            })}
            {!teacherRowGroups.length && <tr><td colSpan={8}><EmptyState title="No matching class-subject entries" body="No teacher has a class-subject assignment matching the current filter for this month." /></td></tr>}
          </tbody>
        </table>
      </div>
      <SavedToast show={saved} />
    </div>
  );
}

/* --------- Assessment Entry (bulk table, mirrors Syllabus) --------- */

function AssessmentEntryPage({ data, mutate, user, navTarget, setNavTarget }) {
  const [mk, setMk] = useState(currentMonthKey());
  const [saved, flash] = useSavedFlash();
  const [manageCriteria, setManageCriteria] = useState(null); // "academic" | "activity" | null
  const [entryDates, setEntryDates] = useState({});
  const assignedClassTypes = getCoordinatorClassTypes(data, user);
  const [classFilter, setClassFilter] = useState(() => assignedClassTypes.length ? "assigned" : "all");
  useEffect(() => { setClassFilter(assignedClassTypes.length ? "assigned" : "all"); }, [assignedClassTypes.join(",")]);
  const monthTeachers = teachersForEntryMonth(data.teachers, mk);
  const filteredTeachers = monthTeachers.filter(t => classFilter === "assigned" ? teacherMatchesAnyClassType(t, assignedClassTypes) : teacherMatchesClassType(t, classFilter));
  // Criteria are per-month (see getMonthCriteria): the selected month's own
  // editable criteria — its override if one has been saved for THIS month,
  // otherwise the shared default template — never another month's edits.
  const monthCriteria = getMonthCriteria(data, mk);
  const academicCriteria = monthCriteria.academic || [];
  const activityCriteria = monthCriteria.activity || [];
  // Academic teachers have one row per class/subject assignment, so a
  // teacher who teaches both PY-1 and EY-2 must only show their PY-1 row
  // when PY is selected — filtering happens on each row's OWN class, not on
  // whether the teacher has a matching class anywhere. Activity teachers
  // have a single whole-teacher assessment record with no per-class
  // breakdown, so their existing teacher-level filter (matches if the
  // teacher has at least one class of that type) is what already applies.
  const academicRowGroups = monthTeachers.filter(t => t.role !== "activity").map(t => ({
    teacher: t,
    rows: rowsForTeacher(t).filter(r => rowMatchesClassFilter(r.class, classFilter, assignedClassTypes)),
  })).filter(g => g.rows.length > 0);
  const activityTeachers = filteredTeachers.filter(t => t.role === "activity");

  // The table HEADER/checkbox columns must show the exact same criteria
  // list the Score column is actually calculating against (criteriaListFor)
  // — never the live Manage Criteria list for a month that already has a
  // frozen snapshot, which would let the Coordinator check boxes that
  // silently don't affect that month's score. This applies the SAME rule
  // to every month, including the current one — a month is only ever shown
  // its live editable list when it genuinely has no snapshot yet; once any
  // row in it has been touched, its own snapshot wins regardless of
  // whether that month happens to be today's calendar month. All rows for
  // the same selected month are assumed to share one snapshot (criteria
  // changes are an org-wide event, not per-teacher), so the first snapshot
  // found among this month's rows is used for the whole table.
  const academicHeaderCriteria = academicRowGroups.map(g => data.monthly?.[g.teacher.id]?.[mk]?.assessmentCriteriaSnapshot).find(s => s && s.length) || academicCriteria;
  const activityHeaderCriteria = activityTeachers.map(t => data.monthly?.[t.id]?.[mk]?.assessmentCriteriaSnapshot).find(s => s && s.length) || activityCriteria;

  // Criteria for the SELECTED month are locked (Manage Criteria disabled)
  // the moment ANY assessment entry has been saved anywhere in that
  // month — one teacher, one row, one criterion is enough — regardless of
  // whether every teacher/class is fully evaluated. This reuses the exact
  // signal that already exists for this purpose: a teacher-month record
  // only ever gets an `assessmentCriteriaSnapshot` once its Assessment has
  // actually been touched (see toggleMark below), so "does this month have
  // a snapshot anywhere" IS "does this month have a saved entry anywhere".
  // No new data structure or versioned-criteria architecture is needed.
  const monthHasAnyAssessmentEntry = monthTeachers.some(t => !!data.monthly?.[t.id]?.[mk]?.assessmentCriteriaSnapshot);

  // This page shows every teacher in bulk tables rather than a per-teacher
  // picker, so direct navigation from Incomplete Evaluations selects the
  // right month and briefly scrolls to / highlights that teacher's row(s) —
  // the same approach Syllabus uses for the same reason.
  const [highlightTeacherId, setHighlightTeacherId] = useState(null);
  useEffect(() => {
    if (navTarget && navTarget.page === "assessment") {
      setMk(navTarget.mk);
      setClassFilter("all");
      setHighlightTeacherId(navTarget.teacherId);
      setNavTarget(null);
      setTimeout(() => {
        document.getElementById(`assessment-row-${navTarget.teacherId}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
      }, 60);
      setTimeout(() => setHighlightTeacherId(null), 4000);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [navTarget]);

  // Backs the new searchable "Find Teacher" dropdown — picking a name here
  // reuses the exact same scroll/highlight mechanism as a direct-navigation
  // link from Incomplete Evaluations, just triggered manually instead of by
  // an incoming navTarget. Never changes the selected month.
  function jumpToTeacher(teacherId) {
    setClassFilter("all");
    setHighlightTeacherId(teacherId);
    setTimeout(() => {
      document.getElementById(`assessment-row-${teacherId}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 60);
    setTimeout(() => setHighlightTeacherId(null), 4000);
  }

  function rowsForTeacher(teacher) {
    const existing = data.monthly?.[teacher.id]?.[mk]?.assessment;
    return reconcileAssignmentRows(existing, teacher.assignments || [], "asm_", () => ({ marks: Object.fromEntries(academicCriteria.map(c => [c, false])), touched: false })).visible;
  }

  // Assessment entries are evaluations of work that has actually happened,
  // so — like Daily Entry's attendance — advance entry for a month that
  // hasn't started yet isn't permitted. Historical and current months stay
  // fully editable; MonthNav itself is left free to navigate to a future
  // month (so it can still be browsed/previewed), but entry is blocked.
  const isFutureMonth = mk > currentMonthKey();

  function toggleMark(teacherId, rowId, crit, entryDate) {
    if (isFutureMonth) return; // validated on save, not just via the disabled checkbox below
    const teacher = data.teachers.find(t => t.id === teacherId);
    if (monthlyEntryDateError(mk, teacher, entryDate)) return;
    mutate(d => {
      if (!d.monthly[teacherId]) d.monthly[teacherId] = {};
      if (!d.monthly[teacherId][mk]) d.monthly[teacherId][mk] = emptyRecord();
      const rec = d.monthly[teacherId][mk];
      // Freeze the criteria list this month's Assessment is actually scored
      // against the FIRST time it's ever touched — a historical month must
      // keep using exactly the criteria that existed when it was evaluated,
      // never whatever the Manage Criteria list happens to contain later.
      // Only set once per record; once frozen it's never overwritten, so
      // adding/removing/renaming criteria afterwards cannot retroactively
      // change an already-evaluated month's score.
      if (!rec.assessmentCriteriaSnapshot) {
        rec.assessmentCriteriaSnapshot = teacher.role === "activity" ? [...activityCriteria] : [...academicCriteria];
      }
      let before, after;
      if (teacher.role === "activity") {
        if (!rec.assessmentGeneral) rec.assessmentGeneral = { marks: {}, touched: false };
        before = !!rec.assessmentGeneral.marks[crit];
        rec.assessmentGeneral.marks[crit] = !rec.assessmentGeneral.marks[crit];
        rec.assessmentGeneral.touched = true;
        rec.assessmentGeneral.entryDate = entryDate;
        after = rec.assessmentGeneral.marks[crit];
      } else {
        const draftTeacher = d.teachers.find(t => t.id === teacherId);
        const { visible, orphaned } = reconcileAssignmentRows(rec.assessment, draftTeacher?.assignments || [], "asm_", () => ({ marks: Object.fromEntries(academicCriteria.map(c => [c, false])), touched: false }));
        const row = visible.find(r => r.id === rowId);
        if (row) {
          before = !!row.marks[crit];
          row.marks[crit] = !row.marks[crit];
          row.touched = true;
          row.entryDate = entryDate;
          after = row.marks[crit];
        }
        // Persist the edited current-assignment rows PLUS any orphaned rows
        // untouched — a removed assignment's historical marks are never
        // dropped from storage, it just never appears here again.
        rec.assessment = [...visible, ...orphaned];
      }
      logAction(d, {
        actorName: user?.name, actorRole: user?.role,
        action: `Assessment — ${teacher?.name} · ${crit} (${formatDateDisplay(entryDate)})`,
        previousValue: before ? "Met" : "Not Met",
        newValue: after ? "Met" : "Not Met",
      });
    });
    flash();
  }

  return (
    <div className="page">
      <div className="page-head" style={{ justifyContent: "flex-end" }}>
        <div className="page-head-actions">
          <SearchableTeacherSelect teachers={monthTeachers} value={null} onChange={jumpToTeacher} placeholder="Find teacher…" />
          <ClassTypeFilter value={classFilter} onChange={setClassFilter} assignedTypes={assignedClassTypes} />
          <MonthNav mk={mk} setMk={setMk} />
        </div>
      </div>

      <div className="page-head">
        <h2 style={{ fontSize: 15 }}>Academic Teachers</h2>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          {isFutureMonth && <span className="hint">{monthLabel(mk)} hasn't started yet — assessment entry opens once the month begins.</span>}
          {user?.role !== "principal" && !isFutureMonth && monthHasAnyAssessmentEntry && <span className="hint">Criteria locked for {monthLabel(mk)} — an assessment entry already exists.</span>}
          {user?.role !== "principal" && <button className="btn btn-ghost" disabled={monthHasAnyAssessmentEntry} title={monthHasAnyAssessmentEntry ? `Assessment criteria are locked for this month because an assessment entry already exists.` : undefined} onClick={() => { if (!monthHasAnyAssessmentEntry) setManageCriteria("academic"); }}>Manage Criteria</button>}
        </div>
      </div>
      <div className="table-card table-card-sticky">
        <table>
          <thead><tr><th>Teacher</th><th>Class · Subject</th>{academicHeaderCriteria.map(c => <th key={c}>{c}</th>)}<th>Entry Date</th><th>Score</th></tr></thead>
          <tbody>
            {academicRowGroups.flatMap(({ teacher: t, rows }, gi) => rows.map((r, i) => {
              // The Score column always reflects this MONTH's frozen criteria
              // snapshot (once one exists) rather than the live Manage
              // Criteria list — checkbox columns above still show the current
              // list so new criteria remain toggleable going forward, but a
              // historical month's percentage never shifts just because the
              // live list changed later.
              const rowCritList = criteriaListFor(data.monthly?.[t.id]?.[mk], t, monthCriteria);
              const dateKey = `${mk}::${t.id}::${r.id}`;
              const entryDate = entryDates[dateKey] || defaultDateForMonthlyRecord(mk, t, r.entryDate);
              const dateError = monthlyEntryDateError(mk, t, entryDate);
              const dateBounds = teacherEntryDateBoundsForMonth(mk, t);
              const hasEligibleDate = dateBounds.min <= dateBounds.max;
              const inactiveFrom = !t.deleted ? effectiveInactiveFrom(t) : null;
              return (
                <tr key={r.id} id={i === 0 ? `assessment-row-${t.id}` : undefined} className={(gi % 2 ? "teacher-group-alt " : "") + (i === 0 ? "teacher-group-start " : "") + (highlightTeacherId === t.id ? "row-highlighted" : "")}>
                  <td>
                    <TeacherIdentity teacher={t} />
                    {inactiveFrom && inactiveFrom !== "1970-01-01" && <div className="hint">Deactivated {formatDateDisplay(inactiveFrom)}</div>}
                  </td>
                  <td>{r.class} · {r.subject}</td>
                  {rowCritList.map(c => <td key={c}><button className={"check-toggle" + (r.marks[c] ? " on" : "")} onClick={() => toggleMark(t.id, r.id, c, entryDate)} disabled={isFutureMonth || !!dateError} title={dateError || (isFutureMonth ? "Assessment can't be entered in advance for a future month." : undefined)}>{r.marks[c] ? "✓" : "✕"}</button></td>)}
                  <td>
                    <input type="date" aria-label={`Assessment entry date for ${t.name} · ${r.class} · ${r.subject}`}
                      min={dateBounds.min} max={dateBounds.max} value={entryDate}
                      disabled={isFutureMonth || !hasEligibleDate}
                      onChange={e => setEntryDates(dates => ({ ...dates, [dateKey]: e.target.value }))} />
                    {dateError && <div className="row-error">{dateError}</div>}
                  </td>
                  <td>{!r.touched ? <span className="hint">Not Evaluated Yet</span> : `${assessmentRowPercentage(r, rowCritList)}%`}</td>
                </tr>
              );
            }))}
            {!academicRowGroups.length && <tr><td colSpan={academicHeaderCriteria.length + 4}><EmptyState title="No matching class-subject entries" body="No academic teacher has a class-subject assignment matching the current filter for this month." /></td></tr>}
          </tbody>
        </table>
      </div>

      {activityTeachers.length > 0 && (
        <>
          <div className="page-head">
            <h2 style={{ fontSize: 15 }}>Activity Teachers</h2>
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              {user?.role !== "principal" && monthHasAnyAssessmentEntry && <span className="hint">Criteria locked for {monthLabel(mk)} — an assessment entry already exists.</span>}
              {user?.role !== "principal" && <button className="btn btn-ghost" disabled={monthHasAnyAssessmentEntry} title={monthHasAnyAssessmentEntry ? `Assessment criteria are locked for this month because an assessment entry already exists.` : undefined} onClick={() => { if (!monthHasAnyAssessmentEntry) setManageCriteria("activity"); }}>Manage Criteria</button>}
            </div>
          </div>
          <div className="table-card table-card-sticky">
            <table>
              <thead><tr><th>Teacher</th><th>Role</th>{activityHeaderCriteria.map(c => <th key={c}>{c}</th>)}<th>Entry Date</th><th>Score</th></tr></thead>
              <tbody>
                {activityTeachers.map((t, ti) => {
                  const monthRec = data.monthly?.[t.id]?.[mk];
                  const rec = monthRec?.assessmentGeneral;
                  const generalMarks = rec?.marks || Object.fromEntries(activityCriteria.map(c => [c, false]));
                  const touched = !!rec?.touched;
                  const rowCritList = criteriaListFor(monthRec, t, monthCriteria);
                  const dateKey = `${mk}::${t.id}::general`;
                  const entryDate = entryDates[dateKey] || defaultDateForMonthlyRecord(mk, t, rec?.entryDate);
                  const dateError = monthlyEntryDateError(mk, t, entryDate);
                  const dateBounds = teacherEntryDateBoundsForMonth(mk, t);
                  const hasEligibleDate = dateBounds.min <= dateBounds.max;
                  const inactiveFrom = !t.deleted ? effectiveInactiveFrom(t) : null;
                  return (
                    <tr key={t.id} id={`assessment-row-${t.id}`} className={(ti % 2 ? "teacher-group-alt " : "") + (highlightTeacherId === t.id ? "row-highlighted" : "")}>
                      <td>
                        <TeacherIdentity teacher={t} />
                        {inactiveFrom && inactiveFrom !== "1970-01-01" && <div className="hint">Deactivated {formatDateDisplay(inactiveFrom)}</div>}
                      </td>
                      <td>{t.subjects.join(", ") || "Activity"}</td>
                      {rowCritList.map(c => <td key={c}><button className={"check-toggle" + (generalMarks[c] ? " on" : "")} onClick={() => toggleMark(t.id, null, c, entryDate)} disabled={isFutureMonth || !!dateError} title={dateError || (isFutureMonth ? "Assessment can't be entered in advance for a future month." : undefined)}>{generalMarks[c] ? "✓" : "✕"}</button></td>)}
                      <td>
                        <input type="date" aria-label={`Assessment entry date for ${t.name}`}
                          min={dateBounds.min} max={dateBounds.max} value={entryDate}
                          disabled={isFutureMonth || !hasEligibleDate}
                          onChange={e => setEntryDates(dates => ({ ...dates, [dateKey]: e.target.value }))} />
                        {dateError && <div className="row-error">{dateError}</div>}
                      </td>
                      <td>{!touched ? <span className="hint">Not Evaluated Yet</span> : `${assessmentRowPercentage({ marks: generalMarks }, rowCritList)}%`}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}

      {manageCriteria && <CriteriaModal data={data} mutate={mutate} kind={manageCriteria} mk={mk} user={user} onClose={() => setManageCriteria(null)} />}
      <SavedToast show={saved} />
    </div>
  );
}

function CriteriaModal({ data, mutate, kind, mk, onClose, user }) {
  // Edits apply to the SELECTED month only — `original` reads this month's
  // own override if one exists, otherwise the shared default template, and
  // `commit` below writes back to that same per-month slot, never to the
  // global template other months still read from.
  const original = getMonthCriteria(data, mk)[kind];
  const [items, setItems] = useState([...original]);
  const [input, setInput] = useState("");
  const [error, setError] = useState("");
  // Marks are still stored keyed by the criterion's NAME (not a stable id),
  // so renaming an existing criterion orphans any marks already saved under
  // its old name. Rather than silently allow that, a rename is held here for
  // explicit confirmation before it's actually committed.
  const [pendingRename, setPendingRename] = useState(null);
  // Closing with unsaved edits (via Escape, the ✕ button, backdrop click,
  // or the Cancel button) must never silently discard them — all of those
  // paths go through requestClose() below instead of calling onClose
  // directly, so Escape behaves exactly like every other close control
  // rather than as a special, riskier shortcut.
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  // Text typed into "New criterion…" but never committed via Add is just
  // as much an unsaved edit as a change to the items list itself — without
  // this, closing (including via Escape) while that input is non-empty
  // would silently drop it with no warning.
  const hasUnsavedEdits = JSON.stringify(items) !== JSON.stringify(original) || input.trim() !== "";
  function requestClose() {
    if (hasUnsavedEdits) { setConfirmDiscard(true); return; }
    onClose();
  }

  function handleAdd() {
    const trimmed = input.trim();
    if (!trimmed) { setError("Criterion name cannot be blank."); return; }
    if (items.some(it => it.trim().toLowerCase() === trimmed.toLowerCase())) {
      setError(`"${trimmed}" already exists as a criterion.`);
      return;
    }
    setItems(l => [...l, trimmed]);
    setInput("");
    setError("");
  }

  function validate(list) {
    for (const it of list) {
      if (!it.trim()) return "Criterion names cannot be blank.";
    }
    const seen = new Set();
    for (const it of list) {
      const key = it.trim().toLowerCase();
      if (seen.has(key)) return `Duplicate criterion: "${it.trim()}". Criterion names must be unique (case-insensitive).`;
      seen.add(key);
    }
    return null;
  }

  function commit(trimmedItems) {
    mutate(d => {
      // "Previous value" for the audit log is whatever this month was
      // actually resolving to a moment ago — its own override if it had
      // one, otherwise whatever it was inheriting from the nearest earlier
      // configured month (or the shared default if none) — not always the
      // raw default template.
      const before = [...resolveCriteriaForMonth(d, mk, kind)];
      if (!d.assessmentCriteriaByMonth) d.assessmentCriteriaByMonth = {};
      if (!d.assessmentCriteriaByMonth[mk]) d.assessmentCriteriaByMonth[mk] = {};
      // Write ONLY this month's own override — never the shared
      // `d.assessmentCriteria` template and never any other month's entry,
      // so a change made while viewing October can never silently affect
      // September, August, or any other month.
      d.assessmentCriteriaByMonth[mk][kind] = trimmedItems;
      // One audit entry per actual save, and only when something genuinely
      // changed — opening and saving without edits must not log a no-op.
      if (JSON.stringify(before) !== JSON.stringify(trimmedItems)) {
        logAction(d, {
          actorName: user?.name, actorRole: user?.role,
          action: `Assessment Criteria — ${kind === "academic" ? "Academic" : "Activity"} Teachers (${monthLabel(mk)})`,
          previousValue: before.join(", ") || "(none)",
          newValue: trimmedItems.join(", ") || "(none)",
        });
      }
    });
    setPendingRename(null);
    onClose();
  }

  function save() {
    const trimmedItems = items.map(it => it.trim());
    const err = validate(trimmedItems);
    if (err) { setError(err); return; }
    setError("");
    // A "rename" must mean a criterion's text genuinely changed — not that
    // the list got reordered, or that one item was deleted while an
    // unrelated new one was added (which can shift everything after it into
    // different array positions). Comparing purely by position, as before,
    // would misread either of those as a rename. Since criteria have no
    // stable id, the safest check available is: a position's old text only
    // counts as "renamed" if that exact text has vanished from the list
    // entirely (so it isn't just sitting at a different position), and the
    // new text at that position is genuinely new (not something that
    // already existed elsewhere before). Pure reordering or a plain
    // add+delete pair leaves nothing matching both conditions, so neither
    // triggers this confirmation — only an actual edited-in-place name does.
    if (!pendingRename && trimmedItems.length === original.length) {
      const disappeared = original.filter(o => !trimmedItems.includes(o));
      const appeared = trimmedItems.filter(n => !original.includes(n));
      const renamed = trimmedItems
        .map((it, i) => ({ from: original[i], to: it }))
        .filter(r => r.from !== r.to && disappeared.includes(r.from) && appeared.includes(r.to));
      if (renamed.length) { setPendingRename(renamed); return; }
    }
    commit(trimmedItems);
  }

  if (pendingRename) {
    return (
      <Modal title="Confirm Criterion Rename" onClose={() => setPendingRename(null)}>
        <p className="page-note">
          Existing Assessment marks are stored against the criterion's current name. Renaming{" "}
          {pendingRename.length === 1 ? "it" : "them"} may leave already-saved marks for the old name
          disconnected from the renamed criterion in past months:
        </p>
        <div className="assignment-list">
          {pendingRename.map((r, i) => <div className="assignment-row" key={i}><span>"{r.from}" → "{r.to}"</span></div>)}
        </div>
        <div className="modal-actions">
          <button className="btn btn-ghost" onClick={() => setPendingRename(null)}>Cancel</button>
          <button className="btn btn-primary" style={{ background: "var(--rose-deep)" }} onClick={() => commit(items.map(it => it.trim()))}>Rename Anyway</button>
        </div>
      </Modal>
    );
  }

  if (confirmDiscard) {
    return (
      <Modal title="Discard Unsaved Changes?" onClose={() => setConfirmDiscard(false)}>
        <p className="page-note">You have unsaved changes to this criteria list. Closing now will discard them.</p>
        <div className="modal-actions">
          <button className="btn btn-ghost" onClick={() => setConfirmDiscard(false)}>Keep Editing</button>
          <button className="btn btn-primary" style={{ background: "var(--rose-deep)" }} onClick={onClose}>Discard Changes</button>
        </div>
      </Modal>
    );
  }

  return (
    <Modal title={`Manage Assessment Criteria — ${kind === "academic" ? "Academic" : "Activity"} Teachers`} onClose={requestClose}>
      <div className="assignment-list">
        {items.map((it, i) => (
          <div className="assignment-row" key={i}>
            <input value={it} onChange={e => { setItems(list => list.map((x, ix) => ix === i ? e.target.value : x)); setError(""); }} />
            <button className="icon-btn" onClick={() => { setItems(list => list.filter((_, ix) => ix !== i)); setError(""); }} aria-label={`Remove criterion ${it || i + 1}`}>✕</button>
          </div>
        ))}
      </div>
      <div className="assignment-add">
        <input value={input} placeholder="New criterion…" onChange={e => setInput(e.target.value)} />
        <button className="btn btn-ghost" onClick={handleAdd}>Add</button>
      </div>
      {error && <div className="row-error" style={{ maxWidth: "none" }}>{error}</div>}
      <div className="modal-actions"><button className="btn btn-ghost" onClick={requestClose}>Cancel</button><button className="btn btn-primary" onClick={save}>Save Criteria</button></div>
    </Modal>
  );
}

/* --------- Classroom Observation + Initiative --------- */

function ClassroomEntryPage({ data, mutate, user, navTarget, setNavTarget }) {
  const [teacherId, setTeacherId] = useState(teachersForEntryMonth(data.teachers, currentMonthKey())[0]?.id || "");
  const [mk, setMk] = useState(currentMonthKey());
  const [tab, setTab] = useState("observation");
  const [saved, flash] = useSavedFlash();
  const [manageCriteria, setManageCriteria] = useState(false);
  const [newObs, setNewObs] = useState(null);
  const [editingObsId, setEditingObsId] = useState(null);
  const [obsError, setObsError] = useState("");
  const [deletingObs, setDeletingObs] = useState(null);
  const [initError, setInitError] = useState("");
  const assignedClassTypes = getCoordinatorClassTypes(data, user);
  const [classFilter, setClassFilter] = useState(() => assignedClassTypes.length ? "assigned" : "all");
  useEffect(() => { setClassFilter(assignedClassTypes.length ? "assigned" : "all"); }, [assignedClassTypes.join(",")]);
  const monthTeachers = teachersForEntryMonth(data.teachers, mk);
  const filteredTeachers = monthTeachers.filter(t => classFilter === "assigned" ? teacherMatchesAnyClassType(t, assignedClassTypes) : teacherMatchesClassType(t, classFilter));
  // Same fallback as Attendance Overview: fall back to the first matching
  // teacher when the current one has fallen out of the filtered list, or
  // clear the selection outright when nothing matches at all, rather than
  // silently leaving a now-out-of-scope teacher selected and editable.
  useEffect(() => {
    if (filteredTeachers.find(t => t.id === teacherId)) return;
    setTeacherId(filteredTeachers.length ? filteredTeachers[0].id : "");
  }, [mk, data, classFilter]);
  // Classroom Observation and Initiative entries must both belong to the
  // currently SELECTED month, never whatever today's date happens to be —
  // reuses the same monthBounds()/defaultDateForMonth() pattern already
  // used by Club Activity logging for exactly this reason.
  const { start: mkStart, end: mkEnd } = monthBounds(mk);
  // Direct navigation from Incomplete Evaluations: jump to the target
  // teacher/month (clearing any active class filter so the target teacher is
  // guaranteed visible), and the Observation or Initiative tab depending on
  // which component was clicked, then clear so it doesn't re-fire on normal
  // navigation. (The Initiative tab's own draft state already re-seeds
  // itself whenever teacherId/mk change, via its existing effect below.)
  useEffect(() => {
    if (navTarget && navTarget.page === "classroom") {
      setMk(navTarget.mk);
      setClassFilter("all");
      setTeacherId(navTarget.teacherId);
      if (navTarget.tab) setTab(navTarget.tab);
      setNavTarget(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [navTarget]);

  const teacher = data.teachers.find(t => t.id === teacherId);
  const observationDateBounds = teacherEntryDateBoundsForMonth(mk, teacher);
  const initiativeDateBounds = teacherEntryDateBoundsForMonth(mk, teacher);
  const hasEligibleDateInMonth = observationDateBounds.min <= observationDateBounds.max;
  const rec = data.monthly?.[teacherId]?.[mk];
  const observations = rec?.discipline?.observations || [];

  function startEditObservation(obs) {
    if (monthlyEntryDateError(mk, teacher, obs.date)) return;
    setEditingObsId(obs.id);
    setNewObs({ ...obs, ratings: { ...obs.ratings } });
    setObsError("");
  }

  function addObservation(obs) {
    if (!teacherId) return; // no teacher selected (e.g. filter matches none) — nothing to save against
    const previous = editingObsId ? observations.find(o => o.id === editingObsId) : null;
    const dateError = monthlyEntryDateError(mk, teacher, previous?.date || obs.date);
    if (dateError) {
      setObsError(`Observation cannot be saved. ${dateError}`);
      return false;
    }
    if (editingObsId && !previous) {
      setObsError("This observation is no longer available.");
      return false;
    }
    mutate(d => {
      if (!d.monthly[teacherId]) d.monthly[teacherId] = {};
      if (!d.monthly[teacherId][mk]) d.monthly[teacherId][mk] = emptyRecord();
      const entries = d.monthly[teacherId][mk].discipline.observations;
      const newValue = Object.entries(obs.ratings).map(([c, v]) => `${c}: ${v}`).join(", ");
      if (editingObsId) {
        const index = entries.findIndex(o => o.id === editingObsId);
        if (index === -1) return;
        entries[index] = { ...obs, id: editingObsId, date: previous.date };
        logAction(d, {
          actorName: user?.name, actorRole: user?.role,
          action: `Classroom Observation edited — ${teacher?.name} (${formatDateDisplay(previous.date)})`,
          previousValue: Object.entries(previous.ratings).map(([c, v]) => `${c}: ${v}`).join(", "),
          newValue,
        });
      } else {
        entries.push(obs);
        logAction(d, {
          actorName: user?.name, actorRole: user?.role,
          action: `Classroom Observation added — ${teacher?.name} (${formatDateDisplay(obs.date)})`,
          previousValue: null,
          newValue,
        });
      }
    });
    flash();
    return true;
  }
  function removeObservation(id) {
    const obs = observations.find(o => o.id === id);
    mutate(d => {
      d.monthly[teacherId][mk].discipline.observations = d.monthly[teacherId][mk].discipline.observations.filter(o => o.id !== id);
      logAction(d, {
        actorName: user?.name, actorRole: user?.role,
        action: `Classroom Observation removed — ${teacher?.name}${obs ? " (" + formatDateDisplay(obs.date) + ")" : ""}`,
        previousValue: obs ? Object.entries(obs.ratings).map(([c, v]) => `${c}: ${v}`).join(", ") : null,
        newValue: null,
      });
    });
    flash();
  }

  // Initiative is now a list of dated entries, exactly like Classroom
  // Observations — each submission requires BOTH ratings together (so a
  // half-filled entry can never exist in storage) and is appended as its
  // own record rather than overwriting whatever was submitted before.
  const initiativeEntries = rec?.initiative?.entries || [];
  const [draftInit, setDraftInit] = useState({ softboard: 0, participation: 0, remark: "" });
  const [initiativeDate, setInitiativeDate] = useState("");
  // Null = the form is composing a brand-new entry (existing behavior).
  // Set to an entry's id while that saved entry is being corrected — the
  // same draftInit form is reused for both, so editing an entry populates
  // it with that entry's saved values rather than opening a second form.
  const [editingInitId, setEditingInitId] = useState(null);
  const [deletingInit, setDeletingInit] = useState(null);
  const editingInitiative = initiativeEntries.find(e => e.id === editingInitId);
  useEffect(() => {
    setDraftInit({ softboard: 0, participation: 0, remark: "" });
    setInitiativeDate(defaultDateForTeacherMonth(mk, teacher));
    setEditingInitId(null);
    setInitError("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [teacherId, mk, teacher?.inactiveFrom, teacher?.deletedDate, teacher?.joinedDate]);

  function startEditInitiative(entry) {
    if (monthlyEntryDateError(mk, teacher, entry.date)) return;
    setEditingInitId(entry.id);
    setDraftInit({ softboard: entry.softboard, participation: entry.participation, remark: entry.remark || "" });
    setInitError("");
  }
  function cancelEditInitiative() {
    setEditingInitId(null);
    setDraftInit({ softboard: 0, participation: 0, remark: "" });
    setInitError("");
  }

  function submitInitiativeEntry() {
    if (!teacherId) return; // no teacher selected (e.g. filter matches none) — nothing to save against
    const entryDate = editingInitiative?.date || initiativeDate;
    const dateError = monthlyEntryDateError(mk, teacher, entryDate);
    if (dateError) {
      setInitError(`Initiative entry cannot be saved. ${dateError}`);
      return;
    }
    if (!draftInit.softboard || !draftInit.participation) {
      setInitError("Both Soft Board Maintenance and Teacher Initiative & Participation ratings are required to submit an entry.");
      return;
    }
    const needsRemark = draftInit.softboard <= 2 || draftInit.participation <= 2;
    if (needsRemark && !draftInit.remark.trim()) {
      setInitError("A remark is required when either rating is 1 (Very Low) or 2 (Low).");
      return;
    }
    setInitError("");
    mutate(d => {
      if (!d.monthly[teacherId]) d.monthly[teacherId] = {};
      if (!d.monthly[teacherId][mk]) d.monthly[teacherId][mk] = emptyRecord();
      if (!Array.isArray(d.monthly[teacherId][mk].initiative?.entries)) d.monthly[teacherId][mk].initiative = { entries: [] };
      const entries = d.monthly[teacherId][mk].initiative.entries;
      if (editingInitId) {
        // Correct the existing entry in place — same id and same date it
        // was originally recorded with, so editing an entry can never
        // create a duplicate or silently move it to a different day.
        const idx = entries.findIndex(e => e.id === editingInitId);
        if (idx !== -1) {
          const before = entries[idx];
          entries[idx] = { ...before, softboard: draftInit.softboard, participation: draftInit.participation, remark: draftInit.remark };
          logAction(d, {
            actorName: user?.name, actorRole: user?.role,
            action: `Initiative entry edited — ${teacher?.name} (${formatDateDisplay(before.date)})`,
            previousValue: `Soft Board: ${before.softboard}/5, Participation: ${before.participation}/5${before.remark ? " — " + before.remark : ""}`,
            newValue: `Soft Board: ${draftInit.softboard}/5, Participation: ${draftInit.participation}/5${draftInit.remark ? " — " + draftInit.remark : ""}`,
          });
        }
      } else {
        // Entries must be stamped with a date inside the currently selected
        // month, not always today — a Coordinator filling in Initiative for
        // a past month must not have that entry silently recorded under
        // today's (different) month.
        const entry = { id: uid("init"), date: entryDate, softboard: draftInit.softboard, participation: draftInit.participation, remark: draftInit.remark };
        entries.push(entry);
        logAction(d, {
          actorName: user?.name, actorRole: user?.role,
          action: `Initiative entry added — ${teacher?.name} (${formatDateDisplay(entry.date)})`,
          previousValue: null,
          newValue: `Soft Board: ${entry.softboard}/5, Participation: ${entry.participation}/5${entry.remark ? " — " + entry.remark : ""}`,
        });
      }
    });
    flash();
    setDraftInit({ softboard: 0, participation: 0, remark: "" });
    setEditingInitId(null);
  }

  function removeInitiativeEntry(id) {
    if (!teacherId) return;
    const entry = initiativeEntries.find(e => e.id === id);
    mutate(d => {
      d.monthly[teacherId][mk].initiative.entries = d.monthly[teacherId][mk].initiative.entries.filter(e => e.id !== id);
      logAction(d, {
        actorName: user?.name, actorRole: user?.role,
        action: `Initiative entry removed — ${teacher?.name}${entry ? " (" + formatDateDisplay(entry.date) + ")" : ""}`,
        previousValue: entry ? `Soft Board: ${entry.softboard}/5, Participation: ${entry.participation}/5${entry.remark ? " — " + entry.remark : ""}` : null,
        newValue: null,
      });
    });
    flash();
    // Deleting the entry currently loaded into the edit form returns the
    // form to its blank "add a new entry" state rather than leaving it
    // pointed at an id that no longer exists.
    if (editingInitId === id) cancelEditInitiative();
  }

  return (
    <div className="page">
      <div className="page-head" style={{ justifyContent: "flex-end" }}>
        <div className="page-head-actions">
          <ClassTypeFilter value={classFilter} onChange={setClassFilter} assignedTypes={assignedClassTypes} />
          <div className="picker-bar">
            <SearchableTeacherSelect teachers={filteredTeachers} value={teacherId} onChange={setTeacherId} placeholder="Select teacher…" />
            <MonthNav mk={mk} setMk={setMk} />
          </div>
        </div>
      </div>
      <div className="role-tabs role-tabs-inline">
        <button className={"role-tab" + (tab === "observation" ? " active" : "")} onClick={() => setTab("observation")}>Classroom Observation</button>
        <button className={"role-tab" + (tab === "initiative" ? " active" : "")} onClick={() => setTab("initiative")}>Responsibility &amp; Initiative</button>
      </div>

      {!filteredTeachers.length ? (
        <EmptyState title="No teachers match this filter" body="No teacher matches the current class filter for this month. Choose a different class filter, or a different month, to continue." />
      ) : tab === "observation" ? (
        <>
          <div className="page-head-actions" style={{ marginBottom: 12 }}>
            {user?.role !== "principal" && <button className="btn btn-ghost" onClick={() => setManageCriteria(true)}>Manage Criteria</button>}
            <button className="btn btn-primary" disabled={!hasEligibleDateInMonth} title={!hasEligibleDateInMonth ? "No eligible active dates remain for this teacher in the selected month." : undefined} onClick={() => { setEditingObsId(null); setObsError(""); setNewObs({ id: uid("obs"), date: defaultDateForTeacherMonth(mk, teacher), ratings: Object.fromEntries(data.disciplineCriteria.map(c => [c, 3])), remark: "" }); }}>+ Add Observation</button>
          </div>
          {observations.map(o => {
            const obsLockErr = monthlyEntryDateError(mk, teacher, o.date);
            return (
              <div className="card observation-card" key={o.id}>
                <div className="observation-head">
                  <b>{formatDateDisplay(o.date)}</b>
                  <div className="row-actions">
                    <button className="row-action-btn" disabled={!!obsLockErr} title={obsLockErr || undefined} onClick={() => startEditObservation(o)}>Edit</button>
                    {user?.role !== "principal" && <button className="icon-btn" onClick={() => setDeletingObs(o)} aria-label={`Delete observation from ${formatDateDisplay(o.date)}`}>✕</button>}
                  </div>
                </div>
                <div className="rating-grid">
                  {Object.entries(o.ratings).map(([c, v]) => (
                    <div key={c} className="rating-row"><span>{c}</span><span className="rating-value">{v} · {RATING_LABELS[v]}</span></div>
                  ))}
                </div>
                {o.remark && <div className="remark-box">"{o.remark}"</div>}
              </div>
            );
          })}
          {!observations.length && <EmptyState title="No observation recorded" body="Add this month's classroom observation for the teacher." />}
        </>
      ) : (
        <>
          {(() => {
            const activeInitDate = editingInitiative?.date || initiativeDate;
            const initDateLockErr = activeInitDate ? monthlyEntryDateError(mk, teacher, activeInitDate) : "";
            return (
              <div className="card">
                <label>Date
                  <input type="date" value={activeInitDate}
                    min={initiativeDateBounds.min} max={initiativeDateBounds.max}
                    disabled={!!editingInitId || mk > currentMonthKey() || !hasEligibleDateInMonth}
                    onChange={e => { setInitiativeDate(e.target.value); setInitError(""); }} />
                </label>
                {initDateLockErr && <div className="row-error" style={{ maxWidth: "none", marginTop: 4, marginBottom: 8 }}>{initDateLockErr}</div>}
                <RatingSlider label="Soft Board Maintenance" value={draftInit.softboard} onChange={v => setDraftInit(s => ({ ...s, softboard: v }))} />
                <RatingSlider label="Teacher Initiative & Participation" value={draftInit.participation} onChange={v => setDraftInit(s => ({ ...s, participation: v }))} />
                <textarea className="remark-input" placeholder="Remark (required if either rating is 1 or 2)…" value={draftInit.remark}
                  onChange={e => setDraftInit(s => ({ ...s, remark: e.target.value }))} />
                {initError && <div className="form-error">{initError}</div>}
                <div className="modal-actions" style={{ marginTop: 10 }}>
                  {editingInitId && <button className="btn btn-ghost" onClick={cancelEditInitiative}>Cancel</button>}
                  <button className="btn btn-primary" disabled={!!initDateLockErr || !hasEligibleDateInMonth} title={initDateLockErr || undefined} onClick={submitInitiativeEntry}>{editingInitId ? "Update Entry" : "Submit Entry"}</button>
                </div>
              </div>
            );
          })()}
          <h3 className="section-title">Saved Entries</h3>
          {initiativeEntries.slice().reverse().map(e => {
            const initLockErr = monthlyEntryDateError(mk, teacher, e.date);
            return (
              <div className={"card observation-card" + (editingInitId === e.id ? " row-highlighted" : "")} key={e.id}>
                <div className="observation-head">
                  <b>{formatDateDisplay(e.date)}</b>
                  <div className="row-actions">
                    <button className="row-action-btn" disabled={!!initLockErr} title={initLockErr || undefined} onClick={() => startEditInitiative(e)}>Edit</button>
                    {user?.role !== "principal" && <button className="row-action-btn row-action-btn-danger" onClick={() => setDeletingInit(e)}>Delete</button>}
                  </div>
                </div>
                <div className="rating-grid">
                  <div className="rating-row"><span>Soft Board Maintenance</span><span className="rating-value">{e.softboard} · {RATING_LABELS[e.softboard]}</span></div>
                  <div className="rating-row"><span>Teacher Initiative &amp; Participation</span><span className="rating-value">{e.participation} · {RATING_LABELS[e.participation]}</span></div>
                </div>
                {e.remark && <div className="remark-box">"{e.remark}"</div>}
              </div>
            );
          })}
          {!initiativeEntries.length && <EmptyState title="No entry recorded" body="Submit this month's Responsibility & Initiative entry for the teacher." />}
        </>
      )}

      {newObs && (
        <Modal title={editingObsId ? "Edit Classroom Observation" : "New Classroom Observation"} onClose={() => { setNewObs(null); setEditingObsId(null); }}>
          <label>Date
            {/* Restricted to the currently selected month — an observation
                can never be saved into a different month than the one the
                Coordinator is viewing. Also capped at today, matching the
                same future-date restriction Daily Entry already enforces
                for attendance: an observation of a lesson that hasn't
                happened yet can't genuinely exist. */}
            <input type="date" value={newObs.date} min={observationDateBounds.min} max={observationDateBounds.max} disabled={!!editingObsId} onChange={e => { setNewObs(o => ({ ...o, date: e.target.value })); setObsError(""); }} />
          </label>
          <div className="rating-grid" style={{ marginTop: 12 }}>
            {data.disciplineCriteria.map(c => (
              <div key={c} className="rating-row">
                <span>{c}</span>
                <RatingSlider compact value={newObs.ratings[c] || 3} onChange={v => setNewObs(o => ({ ...o, ratings: { ...o.ratings, [c]: v } }))} />
              </div>
            ))}
          </div>
          <textarea className="remark-input" placeholder="Remark (required if any criterion is rated 1 or 2)…" value={newObs.remark} onChange={e => setNewObs(o => ({ ...o, remark: e.target.value }))} />
          {obsError && <div className="form-error">{obsError}</div>}
          <div className="modal-actions">
            <button className="btn btn-ghost" onClick={() => { setNewObs(null); setEditingObsId(null); }}>Cancel</button>
            <button className="btn btn-primary" onClick={() => {
              if (!newObs.date || newObs.date < mkStart || newObs.date > mkEnd) {
                setObsError("Observation date must fall within the selected month.");
                return;
              }
              if (newObs.date > todayISO()) {
                setObsError("Observation date cannot be in the future.");
                return;
              }
              const dateError = teacherEntryDateEligibilityError(teacher, newObs.date);
              if (dateError) {
                setObsError(`Observation cannot be saved. ${dateError}`);
                return;
              }
              const hasLowRating = Object.values(newObs.ratings).some(v => v === 1 || v === 2);
              if (hasLowRating && !newObs.remark.trim()) {
                setObsError("A remark is required when any criterion is rated 1 (Very Low) or 2 (Low).");
                return;
              }
              if (addObservation(newObs)) { setNewObs(null); setEditingObsId(null); }
            }}>{editingObsId ? "Save Changes" : "Save Observation"}</button>
          </div>
        </Modal>
      )}
      {manageCriteria && <DisciplineCriteriaModal data={data} mutate={mutate} user={user} onClose={() => setManageCriteria(false)} />}
      {deletingObs && (
        <Modal title="Delete Observation" onClose={() => setDeletingObs(null)}>
          <p style={{ margin: "0 0 18px", fontSize: 13.5, lineHeight: 1.6 }}>
            Delete the classroom observation for <TeacherIdentity teacher={teacher} /> dated <b>{formatDateDisplay(deletingObs.date)}</b>? This will permanently remove its ratings{deletingObs.remark ? " and remark" : ""}. This cannot be undone.
          </p>
          <div className="modal-actions">
            <button className="btn btn-ghost" onClick={() => setDeletingObs(null)}>Cancel</button>
            <button className="btn btn-primary" style={{ background: "var(--rose-deep)" }} onClick={() => { removeObservation(deletingObs.id); setDeletingObs(null); }}>Delete</button>
          </div>
        </Modal>
      )}
      {deletingInit && (
        <Modal title="Delete Initiative Entry" onClose={() => setDeletingInit(null)}>
          <p style={{ margin: "0 0 18px", fontSize: 13.5, lineHeight: 1.6 }}>
            Delete the Responsibility &amp; Initiative entry for <TeacherIdentity teacher={teacher} /> dated <b>{formatDateDisplay(deletingInit.date)}</b>? This will permanently remove its ratings{deletingInit.remark ? " and remark" : ""}. This cannot be undone.
          </p>
          <div className="modal-actions">
            <button className="btn btn-ghost" onClick={() => setDeletingInit(null)}>Cancel</button>
            <button className="btn btn-primary" style={{ background: "var(--rose-deep)" }} onClick={() => { removeInitiativeEntry(deletingInit.id); setDeletingInit(null); }}>Delete</button>
          </div>
        </Modal>
      )}
      <SavedToast show={saved} />
    </div>
  );
}

function DisciplineCriteriaModal({ data, mutate, user, onClose }) {
  const original = data.disciplineCriteria;
  const [items, setItems] = useState([...original]);
  const [input, setInput] = useState("");
  const [error, setError] = useState("");
  // Same unsaved-changes guard as Assessment Criteria's CriteriaModal —
  // Escape, the ✕ button, backdrop click, and Cancel all route through
  // requestClose() so none of them can silently discard an in-progress
  // edit.
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  // Text typed into "New criterion…" but never committed via Add is just
  // as much an unsaved edit as a change to the items list itself — without
  // this, closing (including via Escape) while that input is non-empty
  // would silently drop it with no warning.
  const hasUnsavedEdits = JSON.stringify(items) !== JSON.stringify(original) || input.trim() !== "";
  function requestClose() {
    if (hasUnsavedEdits) { setConfirmDiscard(true); return; }
    onClose();
  }

  function handleAdd() {
    const trimmed = input.trim();
    if (!trimmed) { setError("Criterion name cannot be blank."); return; }
    if (items.some(it => it.trim().toLowerCase() === trimmed.toLowerCase())) {
      setError(`"${trimmed}" already exists as a criterion.`);
      return;
    }
    setItems(l => [...l, trimmed]);
    setInput("");
    setError("");
  }

  function validate(list) {
    for (const it of list) {
      if (!it.trim()) return "Criterion names cannot be blank.";
    }
    const seen = new Set();
    for (const it of list) {
      const key = it.trim().toLowerCase();
      if (seen.has(key)) return `Duplicate criterion: "${it.trim()}". Criterion names must be unique (case-insensitive).`;
      seen.add(key);
    }
    return null;
  }

  function save() {
    const trimmedItems = items.map(it => it.trim());
    const err = validate(trimmedItems);
    if (err) { setError(err); return; }
    mutate(d => {
      const before = [...d.disciplineCriteria];
      d.disciplineCriteria = trimmedItems;
      // Same one-entry-per-genuine-change rule as Assessment Criteria's
      // audit logging — opening and saving with no edits logs nothing.
      if (JSON.stringify(before) !== JSON.stringify(trimmedItems)) {
        logAction(d, {
          actorName: user?.name, actorRole: user?.role,
          action: "Classroom Observation Criteria",
          previousValue: before.join(", ") || "(none)",
          newValue: trimmedItems.join(", ") || "(none)",
        });
      }
    });
    onClose();
  }

  if (confirmDiscard) {
    return (
      <Modal title="Discard Unsaved Changes?" onClose={() => setConfirmDiscard(false)}>
        <p className="page-note">You have unsaved changes to this criteria list. Closing now will discard them.</p>
        <div className="modal-actions">
          <button className="btn btn-ghost" onClick={() => setConfirmDiscard(false)}>Keep Editing</button>
          <button className="btn btn-primary" style={{ background: "var(--rose-deep)" }} onClick={onClose}>Discard Changes</button>
        </div>
      </Modal>
    );
  }

  return (
    <Modal title="Manage Classroom Observation Criteria" onClose={requestClose}>
      <div className="assignment-list">
        {items.map((it, i) => (
          <div className="assignment-row" key={i}>
            <input value={it} onChange={e => { setItems(l => l.map((x, ix) => ix === i ? e.target.value : x)); setError(""); }} />
            <button className="icon-btn" onClick={() => { setItems(l => l.filter((_, ix) => ix !== i)); setError(""); }} aria-label={`Remove criterion ${it || i + 1}`}>✕</button>
          </div>
        ))}
      </div>
      <div className="assignment-add"><input value={input} placeholder="New criterion…" onChange={e => setInput(e.target.value)} /><button className="btn btn-ghost" onClick={handleAdd}>Add</button></div>
      {error && <div className="row-error" style={{ maxWidth: "none" }}>{error}</div>}
      <div className="modal-actions"><button className="btn btn-ghost" onClick={requestClose}>Cancel</button><button className="btn btn-primary" onClick={save}>Save Criteria</button></div>
    </Modal>
  );
}

function RatingSlider({ label, value, onChange, compact }) {
  return (
    <div className={compact ? "rating-slider compact" : "rating-slider"}>
      {label && <div className="rating-slider-label">{label} <span className="hint">{value}/5 · {RATING_LABELS[value]}</span></div>}
      <div className="rating-dots">
        {[1, 2, 3, 4, 5].map(n => <button key={n} type="button" className={"rating-dot" + (n <= value ? " filled" : "")} onClick={() => onChange(n)} aria-label={`${label ? label + " — " : ""}rate ${n} of 5${n === value ? " (selected)" : ""}`} aria-pressed={n === value} />)}
      </div>
    </div>
  );
}

/* --------- Club Activity Entry --------- */

// A historical month's default log date should fall within THAT month, not
// always today — today's day-of-month, clamped to however many days that
// month actually has (e.g. the 31st in a 30-day month becomes the 30th).
// The current month still simply defaults to today, exactly as before.
function defaultDateForMonth(mk) {
  if (mk === currentMonthKey()) return todayISO();
  const [y, m] = mk.split("-").map(Number);
  const today = new Date();
  const daysInMonth = new Date(y, m, 0).getDate();
  const day = Math.min(today.getDate(), daysInMonth);
  return mk + "-" + String(day).padStart(2, "0");
}

function defaultDateForTeacherMonth(mk, teacher) {
  const { start, end } = monthBounds(mk);
  let date = defaultDateForMonth(mk);
  if (teacher?.joinedDate && teacher.joinedDate > date && teacher.joinedDate <= end) date = teacher.joinedDate;
  const cutoffs = [
    teacher?.deleted ? (teacher.deletedDate || todayISO()) : null,
    effectiveInactiveFrom(teacher),
  ].filter(Boolean);
  const firstIneligibleDate = cutoffs.filter(cutoff => cutoff > start && cutoff <= end).sort()[0];
  if (firstIneligibleDate && date >= firstIneligibleDate) {
    const previous = new Date(firstIneligibleDate + "T00:00:00");
    previous.setDate(previous.getDate() - 1);
    date = `${previous.getFullYear()}-${String(previous.getMonth() + 1).padStart(2, "0")}-${String(previous.getDate()).padStart(2, "0")}`;
  }
  if (teacher && mk <= currentMonthKey() && monthlyEntryDateError(mk, teacher, date)) {
    const { min, max } = teacherEntryDateBoundsForMonth(mk, teacher);
    if (min <= max) {
      for (let d = new Date(max + "T00:00:00"); ; d.setDate(d.getDate() - 1)) {
        const candidate = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
        if (candidate < min) break;
        if (!monthlyEntryDateError(mk, teacher, candidate)) return candidate;
      }
    }
  }
  return date;
}

function ClubEntryPage({ data, mutate, user }) {
  const [mk, setMk] = useState(currentMonthKey());
  const [saved, flash] = useSavedFlash();
  const [newLog, setNewLog] = useState(null);
  const [newLogError, setNewLogError] = useState("");
  const [deletingLog, setDeletingLog] = useState(null);
  // Teachers selectable for logging an activity must match the SELECTED
  // month, not today's live active status — a teacher active in August but
  // deactivated since must still be loggable/viewable for August, and a
  // teacher who only joined in September must not appear for August.
  // `teachersForMonth` already applies exactly that date-window logic. This
  // is still used for the page-level table/grouping (which only cares about
  // the month), but the Log Activity form itself uses the stricter
  // date-specific `teachersForDate` below, since a teacher's eligibility can
  // actually change mid-month (e.g. deactivated on the 15th).
  const monthTeachers = teachersForEntryMonth(data.teachers, mk);
  const monthTeacherIds = new Set(monthTeachers.map(t => t.id));
  const logs = data.clubLog.filter(l => l.date.startsWith(mk) && monthTeacherIds.has(l.teacherId));
  const logGroups = useMemo(() => groupLogsByTeacher(logs), [logs]);
  const { start: mkStart, end: mkEnd } = monthBounds(mk);

  function addLog(l) {
    const t = data.teachers.find(t => t.id === l.teacherId);
    const dateError = teacherEntryDateEligibilityError(t, l.date);
    if (dateError) {
      setNewLogError(`Activity cannot be saved. ${dateError}`);
      return false;
    }
    mutate(d => {
      d.clubLog.push(l);
      logAction(d, {
        actorName: user?.name, actorRole: user?.role,
        action: `Club Activity logged — ${t?.name || "Teacher"} · ${l.activity} (${formatDateDisplay(l.date)})`,
        previousValue: null, newValue: l.status === "conducted" ? "Conducted" : "Not Conducted",
      });
    });
    flash();
    return true;
  }
  function toggleStatus(id) {
    mutate(d => {
      const l = d.clubLog.find(l => l.id === id);
      const t = data.teachers.find(t => t.id === l.teacherId);
      const before = l.status;
      l.status = l.status === "conducted" ? "not_conducted" : "conducted";
      logAction(d, {
        actorName: user?.name, actorRole: user?.role,
        action: `Club Activity status — ${t?.name || "Teacher"} · ${l.activity} (${formatDateDisplay(l.date)})`,
        previousValue: before === "conducted" ? "Conducted" : "Not Conducted",
        newValue: l.status === "conducted" ? "Conducted" : "Not Conducted",
      });
    });
    flash();
  }
  function removeLog(id) {
    const l = data.clubLog.find(l => l.id === id);
    const t = l ? data.teachers.find(t => t.id === l.teacherId) : null;
    mutate(d => {
      d.clubLog = d.clubLog.filter(l => l.id !== id);
      logAction(d, {
        actorName: user?.name, actorRole: user?.role,
        action: `Club Activity removed — ${t?.name || "Teacher"}${l ? " · " + l.activity + " (" + formatDateDisplay(l.date) + ")" : ""}`,
        previousValue: l ? (l.status === "conducted" ? "Conducted" : "Not Conducted") : null,
        newValue: null,
      });
    });
    flash();
  }
  function updateRemark(id, remark) {
    const l = data.clubLog.find(l => l.id === id);
    const before = l?.remark || "";
    if (before === remark) return;
    const t = l ? data.teachers.find(t => t.id === l.teacherId) : null;
    mutate(d => {
      const row = d.clubLog.find(r => r.id === id);
      row.remark = remark;
      logAction(d, {
        actorName: user?.name, actorRole: user?.role,
        action: `Club Activity remark — ${t?.name || "Teacher"}${l ? " · " + l.activity : ""}`,
        previousValue: before || "—", newValue: remark || "—",
      });
    });
  }

  return (
    <div className="page">
      <div className="page-head" style={{ justifyContent: "flex-end" }}>
        <div className="page-head-actions"><MonthNav mk={mk} setMk={setMk} /><button className="btn btn-primary" onClick={() => {
          setNewLogError("");
          const monthEligible = teachersForEntryMonth(data.teachers, mk);
          const initialDate = defaultDateForTeacherMonth(mk, monthEligible[0]);
          const eligible = teachersForEntryDate(data.teachers, initialDate);
          setNewLog({ id: uid("cl"), teacherId: eligible[0]?.id || "", activity: "", date: initialDate, status: "conducted", remark: "" });
        }}>+ Log Activity</button></div>
      </div>
      <p className="page-note">This section only tracks whether an already-assigned club activity or extra class took place. It does not affect the Teacher Performance Score.</p>
      <div className="table-card">
        <table>
          <thead><tr><th>Teacher</th><th>Activity</th><th>Date</th><th>Status</th><th>Remark</th><th></th></tr></thead>
          <tbody>
            {logGroups.flatMap(({ teacherId, rows }, gi) => rows.map((l, ri) => {
              const t = data.teachers.find(t => t.id === l.teacherId);
              return (
                <tr key={l.id} className={(gi % 2 ? "teacher-group-alt " : "") + (ri === 0 ? "teacher-group-start" : "")}>
                  <td>{t ? <TeacherIdentity teacher={t} /> : "—"}</td><td>{l.activity}</td><td>{formatDateDisplay(l.date)}</td>
                  <td><button className={"check-toggle" + (l.status === "conducted" ? " on" : "")} onClick={() => toggleStatus(l.id)}>{l.status === "conducted" ? "✓ Conducted" : "✕ Not Conducted"}</button></td>
                  <td><input className="remark-cell" defaultValue={l.remark} onBlur={e => updateRemark(l.id, e.target.value)} placeholder="Optional remark" /></td>
                  <td><button className="icon-btn" onClick={() => setDeletingLog(l)} aria-label={`Delete club activity entry for ${t?.name || "teacher"}`}>✕</button></td>
                </tr>
              );
            }))}
          </tbody>
        </table>
      </div>
      {newLog && (() => {
        // Teacher eligibility is re-derived from the LOG'S OWN date every
        // render, not the page's month — a teacher active on the 5th but
        // deactivated on the 15th must disappear from this dropdown the
        // moment the Coordinator picks a date on/after the 15th, even though
        // both dates fall in the same selected month.
        const dateEligible = teachersForEntryDate(data.teachers, newLog.date);
        function changeLogDate(value) {
          if (!value) return;
          const nextEligible = teachersForEntryDate(data.teachers, value);
          setNewLog(l => ({
            ...l,
            date: value,
            teacherId: nextEligible.some(t => t.id === l.teacherId) ? l.teacherId : (nextEligible[0]?.id || ""),
          }));
          setNewLogError("");
        }
        return (
          <Modal title="Log Club Activity" onClose={() => setNewLog(null)}>
            <div className="log-activity-form">
              <label>
                <span className="log-activity-label">Teacher</span>
                <SearchableTeacherSelect
                  teachers={dateEligible}
                  value={newLog.teacherId}
                  onChange={teacherId => { setNewLog(l => ({ ...l, teacherId })); setNewLogError(""); }}
                  placeholder="Select teacher…"
                />
                {!dateEligible.length && <div className="row-error" style={{ maxWidth: "none" }}>No teacher is eligible for this date.</div>}
              </label>
              <label>
                <span className="log-activity-label">Activity</span>
                <input type="text" value={newLog.activity} onChange={e => { setNewLog(l => ({ ...l, activity: e.target.value })); setNewLogError(""); }} placeholder="Enter activity name or details" />
              </label>
              <label>
                <span className="log-activity-label">Date</span>
                {/* Restricted to the currently selected month — a logged
                    activity can never be saved into a different month than
                    the one the Coordinator is viewing. */}
                <input type="date" value={newLog.date} min={mkStart} max={mkEnd} onChange={e => changeLogDate(e.target.value)} />
              </label>
              <label>
                <span className="log-activity-label">Remark (Optional)</span>
                <input type="text" value={newLog.remark} onChange={e => setNewLog(l => ({ ...l, remark: e.target.value }))} placeholder="Optional remark" />
              </label>
              {newLogError && <div className="row-error" style={{ maxWidth: "none" }}>{newLogError}</div>}
            </div>
            <div className="modal-actions"><button className="btn btn-ghost" onClick={() => setNewLog(null)}>Cancel</button>
              <button className="btn btn-primary" onClick={() => {
                const trimmed = newLog.activity.trim();
                if (!trimmed) { setNewLogError("Activity name cannot be blank."); return; }
                if (newLog.date < mkStart || newLog.date > mkEnd) { setNewLogError("Activity date must fall within the selected month."); return; }
                if (!newLog.teacherId || !dateEligible.some(t => t.id === newLog.teacherId)) { setNewLogError("Select a teacher who is eligible for this date."); return; }
                if (addLog({ ...newLog, activity: trimmed })) setNewLog(null);
              }}>Save</button>
            </div>
          </Modal>
        );
      })()}
      {deletingLog && (
        <Modal title="Delete Club Activity Entry" onClose={() => setDeletingLog(null)}>
          <p style={{ margin: "0 0 18px", fontSize: 13.5, lineHeight: 1.6 }}>
            Delete the club activity entry for <b>{data.teachers.find(t => t.id === deletingLog.teacherId)?.name || "this teacher"}</b> — <b>{deletingLog.activity}</b> on <b>{formatDateDisplay(deletingLog.date)}</b>? This cannot be undone.
          </p>
          <div className="modal-actions">
            <button className="btn btn-ghost" onClick={() => setDeletingLog(null)}>Cancel</button>
            <button className="btn btn-primary" style={{ background: "var(--rose-deep)" }} onClick={() => { removeLog(deletingLog.id); setDeletingLog(null); }}>Delete</button>
          </div>
        </Modal>
      )}
      <SavedToast show={saved} />
    </div>
  );
}

/* --------- Leaderboard & Reward (Coordinator) --------- */

function LeaderboardRewardPage({ data, mutate, user }) {
  const [mk, setMk] = useState(currentMonthKey());
  const [saved, flash] = useSavedFlash();
  const lb = data.leaderboard?.[mk];
  const reward = data.reward?.[mk] || { name: "", released: false };
  const [rewardName, setRewardName] = useState(reward.name);
  useEffect(() => { setRewardName(reward.name); }, [mk]);

  const preview = computeTop3(data.teachers, data.monthly, mk, getMonthCriteria(data, mk), data);

  // The leaderboard only ever stores a "released" flag per month — rankings and
  // scores are always computed live from the current monthly records (below),
  // so Teacher login can never show a stale/frozen snapshot.
  function release() {
    mutate(d => {
      d.leaderboard[mk] = { ...(d.leaderboard[mk] || {}), released: true, publishedTop3: preview };
      logAction(d, {
        actorName: user?.name, actorRole: user?.role,
        action: `Leaderboard released — ${monthLabel(mk)}`,
        previousValue: "Not released",
        newValue: preview.length ? `Released — Top: ${preview.map(p => p.name).join(", ")}` : "Released",
      });
    });
    flash();
  }
  function unrelease() {
    mutate(d => {
      if (d.leaderboard[mk]) d.leaderboard[mk].released = false;
      logAction(d, {
        actorName: user?.name, actorRole: user?.role,
        action: `Leaderboard unreleased — ${monthLabel(mk)}`,
        previousValue: "Released",
        newValue: "Not released",
      });
    });
    flash();
  }
  function saveReward() {
    const before = reward.name;
    if (before === rewardName) { flash(); return; }
    mutate(d => {
      d.reward[mk] = { name: rewardName, released: reward.released };
      logAction(d, {
        actorName: user?.name, actorRole: user?.role,
        action: `Reward/Coupon edited — ${monthLabel(mk)}`,
        previousValue: before || "(unnamed reward)",
        newValue: rewardName || "(unnamed reward)",
      });
    });
    flash();
  }
  function toggleRewardRelease() {
    const willRelease = !reward.released;
    mutate(d => {
      d.reward[mk] = { name: rewardName, released: willRelease };
      logAction(d, {
        actorName: user?.name, actorRole: user?.role,
        action: willRelease ? `Reward/Coupon released — ${monthLabel(mk)}` : `Reward/Coupon unpublished — ${monthLabel(mk)}`,
        previousValue: willRelease ? "Not released" : "Released",
        newValue: willRelease ? (rewardName || "(unnamed reward)") : "Not released",
      });
    });
    flash();
  }

  return (
    <div className="page">
      <div className="page-head" style={{ justifyContent: "flex-end" }}><MonthNav mk={mk} setMk={setMk} /></div>

      <div className="two-col">
        <div className="card">
          <h3>Monthly Leaderboard</h3>
          <p className="page-note">Ranking is based only on {monthLabel(mk)}'s performance and stays hidden from teachers until released.</p>
          <div className="mini-list mini-list-medals">
            {preview.map(s => (
              <div className="mini-row" data-position={s.position} key={s.teacherId}><span className="mini-rank">{POSITION_MEDAL[s.position]}</span><span className="mini-name">{s.name}</span><span className="mini-score">{s.score}</span></div>
            ))}
            {!preview.length && <EmptyState title="No teachers scored yet" body="Enter this month's evaluations first." />}
          </div>
          {lb?.released ? (
            <div className="release-row"><Badge tone="sage">Released to teachers</Badge><button className="btn btn-ghost" onClick={unrelease}>Unrelease</button></div>
          ) : (
            <button className="btn btn-primary btn-block" onClick={release}>Compute &amp; Release Leaderboard</button>
          )}
        </div>

        <div className="card">
          <h3>🏆 Monthly Top Performer Reward</h3>
          <p className="page-note">Visible to teachers independently of the leaderboard — it never reveals the winner early.</p>
          <label>Reward / Coupon Name<input value={rewardName} onChange={e => setRewardName(e.target.value)} placeholder="e.g. Weekend Getaway Voucher" /></label>
          <div className="modal-actions">
            <button className="btn btn-ghost" onClick={saveReward}>Save</button>
            <button className="btn btn-primary" onClick={toggleRewardRelease}>{reward.released ? "Unpublish" : "Publish"} Reward</button>
          </div>
          {reward.released && <Badge tone="terracotta">Visible to all teachers</Badge>}
        </div>
      </div>
      <SavedToast show={saved} />
    </div>
  );
}

/* --------- Reports --------- */

const REPORT_FACTORS = [
  { key: "attendance", label: "Attendance & Punctuality", max: 20 },
  { key: "syllabus", label: "Syllabus / Curriculum Completion", max: 25 },
  { key: "assessment", label: "Assessment & Evaluation", max: 25 },
  { key: "discipline", label: "Classroom Discipline & Management", max: 25 },
  { key: "initiative", label: "Teacher Responsibility & Initiative", max: 5 },
];

function factorScoreOf(factors, key) {
  if (key === "attendance") return factors.attendance.score20;
  if (key === "syllabus") return factors.syllabus.score25;
  if (key === "assessment") return factors.assessment.score25;
  if (key === "discipline") return factors.discipline.score25;
  if (key === "initiative") return factors.initiative.score5;
  return 0;
}

function collectRemarks(rec) {
  if (!rec) return [];
  const list = [];
  (rec.discipline?.observations || []).forEach(o => { if (o.remark && o.remark.trim()) list.push({ label: `Observation (${formatDateDisplay(o.date)})`, text: o.remark.trim() }); });
  (rec.initiative?.entries || []).forEach(e => { if (e.remark && e.remark.trim()) list.push({ label: `Responsibility & Initiative (${formatDateDisplay(e.date)})`, text: e.remark.trim() }); });
  if (rec.remarks && rec.remarks.trim()) list.push({ label: "General", text: rec.remarks.trim() });
  return list;
}

// Per-factor completeness — used both for report display (never show a
// numeric score for a factor that hasn't actually been entered yet) and as
// the one shared definition of "complete" behind calcOverall's `evaluated`
// flag, Incomplete Evaluations, and every completion indicator in the app.
// This never alters factorScoreOf's underlying numbers.
//
// `data` and `mk` are optional (trailing) — every call site in this app now
// passes them so attendance gets the real, date-by-date completion check
// (isAttendanceFullyEntered: every required date up to today/month-end,
// excluding holidays, must have an entry — not merely "at least one entry
// exists anywhere"). They're optional purely as a defensive fallback to the
// old, weaker "at least one entry" check for any caller that genuinely
// can't supply them, rather than throwing.
function isFactorComplete(rec, teacher, key, data, mk) {
  if (key === "syllabus") return isSyllabusFullyEntered(rec, teacher);
  if (key === "assessment") return isAssessmentFullyEntered(rec, teacher);
  if (key === "attendance") {
    if (data && mk) return isAttendanceFullyEntered(data, teacher, mk, rec);
    return (rec?.attendance ? Object.keys(rec.attendance).length : 0) > 0;
  }
  if (key === "discipline") return (rec?.discipline?.observations || []).length > 0;
  if (key === "initiative") return (rec?.initiative?.entries || []).length > 0;
  return true;
}

function ReportsPage({ data }) {
  const [mk, setMk] = useState(currentMonthKey());
  const [type, setType] = useState("monthly");
  const active = teachersForMonth(data.teachers, mk);

  // --- Factor-wise Performance Report: exactly one factor, all teachers ---
  const [factorKey, setFactorKey] = useState("attendance");
  const activeFactor = REPORT_FACTORS.find(f => f.key === factorKey) || REPORT_FACTORS[0];
  const factorRows = active.map(t => {
    const rec = data.monthly?.[t.id]?.[mk];
    const { factors } = calcOverall(rec, t, getMonthCriteria(data, mk), data, mk);
    return { id: t.id, name: t.name, profilePhoto: t.profilePhoto, score: factorScoreOf(factors, activeFactor.key), complete: isFactorComplete(rec, t, activeFactor.key, data, mk) };
  });

  // --- Individual Teacher Performance Report: exactly one teacher, all factors ---
  const [teacherId, setTeacherId] = useState(active[0]?.id || "");
  // Must reconcile whenever the SELECTED MONTH changes, not only when
  // `data` itself changes — otherwise a teacher who has no record in the
  // newly selected month stays selected in the dropdown while the report
  // content below silently falls back to a different teacher (active[0]),
  // leaving the dropdown and the displayed report disagreeing with each
  // other. Depending on `mk` as well (alongside the existing `data` watch,
  // for when a teacher is edited/removed without the month changing) fixes
  // that without otherwise touching this effect's behavior.
  useEffect(() => { if (!active.find(t => t.id === teacherId) && active.length) setTeacherId(active[0].id); }, [mk, data]);
  const selectedTeacher = active.find(t => t.id === teacherId) || active[0] || null;
  const selectedRec = selectedTeacher ? data.monthly?.[selectedTeacher.id]?.[mk] : null;
  const selectedCalc = selectedTeacher ? calcOverall(selectedRec, selectedTeacher, getMonthCriteria(data, mk), data, mk) : null;
  const selectedRemarks = collectRemarks(selectedRec);

  // --- Monthly Performance Report (unchanged) ---
  const rows = active.map(t => {
    const rec = data.monthly?.[t.id]?.[mk];
    const { overall, factors, evaluated } = calcOverall(rec, t, getMonthCriteria(data, mk), data, mk);
    return {
      id: t.id, name: t.name, profilePhoto: t.profilePhoto, subjects: t.subjects.join("/"),
      attendance: isFactorComplete(rec, t, "attendance", data, mk) ? factors.attendance.score20 : null,
      syllabus: isFactorComplete(rec, t, "syllabus", data, mk) ? factors.syllabus.score25 : null,
      assessment: isFactorComplete(rec, t, "assessment", data, mk) ? factors.assessment.score25 : null,
      discipline: isFactorComplete(rec, t, "discipline", data, mk) ? factors.discipline.score25 : null,
      initiative: isFactorComplete(rec, t, "initiative", data, mk) ? factors.initiative.score5 : null,
      overall, evaluated,
    };
  });

  // --- Term / Year-end Summary: averages each teacher's evaluated months
  // across the selected window into one cumulative view. Uses the union of
  // teachers who existed in ANY month of the window — not just the current
  // month — so someone who left partway through the term still shows up
  // for the months they were genuinely active, and someone who joined
  // partway through never appears for months before they existed. ---
  const [termSpan, setTermSpan] = useState(3);
  const termMonthList = useMemo(() => Array.from({ length: termSpan }, (_, i) => shiftMonth(mk, -(termSpan - 1 - i))), [mk, termSpan]);
  // Date-window based only (isTeacherActiveInMonth), matching teachersForMonth
  // above — a teacher's current `active` flag must not exclude months where
  // they were genuinely active, the same way it must not for deletion.
  const termTeachers = useMemo(() => (data.teachers || []).filter(t => termMonthList.some(m => isTeacherActiveInMonth(t, m))), [data, termMonthList]);
  const termRows = termTeachers.map(t => {
    // Each factor is averaged only across the months where THAT factor was
    // actually completed (isFactorComplete) — a month where, say, only one
    // of two required classes had Syllabus entered must not drag the
    // Syllabus average down as if the missing class scored zero. The
    // "Months Evaluated" count and Overall average keep the existing
    // (unchanged) month-level evaluated flag/formula.
    const monthEntries = termMonthList.filter(m => isTeacherActiveInMonth(t, m)).map(m => {
      const rec = data.monthly?.[t.id]?.[m];
      return { rec, m, calc: calcOverall(rec, t, getMonthCriteria(data, m), data, m) };
    });
    const evaluatedEntries = monthEntries.filter(e => e.calc.evaluated);
    if (!evaluatedEntries.length) return { id: t.id, name: t.name, profilePhoto: t.profilePhoto, monthsEvaluated: 0, attendance: null, syllabus: null, assessment: null, discipline: null, initiative: null, overall: null };
    const avgFactor = (key) => {
      const complete = monthEntries.filter(e => isFactorComplete(e.rec, t, key, data, e.m));
      return complete.length ? round1(complete.reduce((a, e) => a + factorScoreOf(e.calc.factors, key), 0) / complete.length) : null;
    };
    return {
      id: t.id,
      name: t.name,
      profilePhoto: t.profilePhoto,
      monthsEvaluated: evaluatedEntries.length,
      attendance: avgFactor("attendance"),
      syllabus: avgFactor("syllabus"),
      assessment: avgFactor("assessment"),
      discipline: avgFactor("discipline"),
      initiative: avgFactor("initiative"),
      overall: round1(evaluatedEntries.reduce((a, e) => a + e.calc.overall, 0) / evaluatedEntries.length),
    };
  });
  const termRangeLabel = `${monthLabel(termMonthList[0])} – ${monthLabel(termMonthList[termMonthList.length - 1])}`;

  const reportTypeLabel = type === "trend" ? "Performance Trends"
    : type === "factor" ? "Factor-wise Performance Report"
    : type === "individual" ? "Individual Teacher Performance Report"
    : type === "term" ? "Term / Year-end Summary"
    : "Monthly Performance Report";

  // Generates a real, working .xlsx workbook (via SheetJS) reflecting exactly
  // what the currently selected report section is showing — not a renamed CSV.
  function exportExcel() {
    const wb = XLSX.utils.book_new();
    const generatedOn = new Date().toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" });
    let extraFilterRows = [];

    if (type === "trend") {
      const months = [shiftMonth(mk, -2), shiftMonth(mk, -1), mk];
      const trendRows = months.map(m => {
        const mTeachers = teachersForMonth(data.teachers, m);
        const evaluatedScores = mTeachers.map(t => calcOverall(data.monthly?.[t.id]?.[m], t, getMonthCriteria(data, m), data, m)).filter(c => c.evaluated).map(c => c.overall);
        return {
          Month: monthLabel(m),
          // A month with no fully-evaluated teachers gets a blank cell, not
          // a misleading 0 — matching the on-screen trend chart's `null`.
          "Average School Performance (/100)": evaluatedScores.length ? round1(evaluatedScores.reduce((a, b) => a + b, 0) / evaluatedScores.length) : "—",
        };
      });
      const ws = XLSX.utils.json_to_sheet(trendRows);
      ws["!cols"] = [{ wch: 20 }, { wch: 30 }];
      XLSX.utils.book_append_sheet(wb, ws, "Performance Trend");
    } else if (type === "factor") {
      extraFilterRows = [["Factor", activeFactor.label]];
      // Matches the on-screen Factor Report exactly (see the table below,
      // which renders "—" for any row where r.complete is false) — an
      // incomplete factor's internal partial score is never exported as if
      // it were a finished number.
      const sheetRows = factorRows.map(r => ({ Teacher: r.name, [`${activeFactor.label} (/${activeFactor.max})`]: r.complete ? r.score : "—" }));
      const ws = XLSX.utils.json_to_sheet(sheetRows);
      ws["!cols"] = [{ wch: 24 }, { wch: 30 }];
      XLSX.utils.book_append_sheet(wb, ws, "Factor-wise Report".slice(0, 31));
    } else if (type === "individual") {
      extraFilterRows = [["Teacher", selectedTeacher?.name || "—"]];
      const sheetRows = selectedTeacher ? [
        // Matches the on-screen Individual Report table exactly (same
        // isFactorComplete check as the table below) — an incomplete
        // factor's internal partial score is never exported as a finished
        // "x / max" figure.
        ...REPORT_FACTORS.map(f => ({ "Performance Factor": f.label, Score: isFactorComplete(selectedRec, selectedTeacher, f.key, data, mk) ? `${factorScoreOf(selectedCalc.factors, f.key)} / ${f.max}` : "—" })),
        { "Performance Factor": "Overall Monthly Performance Score", Score: `${selectedCalc.overall} / 100` },
        { "Performance Factor": "Status", Score: selectedCalc.evaluated ? "Evaluated" : "In Progress" },
      ] : [];
      const ws = XLSX.utils.json_to_sheet(sheetRows);
      ws["!cols"] = [{ wch: 36 }, { wch: 16 }];
      XLSX.utils.book_append_sheet(wb, ws, selectedTeacher ? selectedTeacher.name.slice(0, 31) : "Individual Performance");
      if (selectedRemarks.length) {
        const remarkWs = XLSX.utils.json_to_sheet(selectedRemarks.map(r => ({ Source: r.label, Remark: r.text })));
        remarkWs["!cols"] = [{ wch: 24 }, { wch: 50 }];
        XLSX.utils.book_append_sheet(wb, remarkWs, "Coordinator Remarks");
      }
    } else if (type === "term") {
      extraFilterRows = [["Range", termRangeLabel]];
      const sheetRows = termRows.map(r => ({
        Teacher: r.name,
        "Months Evaluated": r.monthsEvaluated,
        "Avg Attendance (/20)": r.attendance ?? "—",
        "Avg Syllabus (/25)": r.syllabus ?? "—",
        "Avg Assessment (/25)": r.assessment ?? "—",
        "Avg Discipline (/25)": r.discipline ?? "—",
        "Avg Initiative (/5)": r.initiative ?? "—",
        "Avg Overall (/100)": r.overall ?? "—",
      }));
      const ws = XLSX.utils.json_to_sheet(sheetRows);
      ws["!cols"] = [{ wch: 22 }, { wch: 16 }, { wch: 16 }, { wch: 14 }, { wch: 16 }, { wch: 14 }, { wch: 14 }, { wch: 14 }];
      XLSX.utils.book_append_sheet(wb, ws, "Term Summary");
    } else {
      const sheetRows = rows.map(r => ({
        Teacher: r.name,
        Subjects: r.subjects,
        // r.attendance/syllabus/assessment/discipline/initiative are already
        // null for an incomplete factor (see their isFactorComplete-gated
        // computation above) — rendered here as "—", the same empty-value
        // convention used on screen, instead of a blank/empty Excel cell.
        "Attendance (/20)": r.attendance !== null ? r.attendance : "—",
        "Syllabus (/25)": r.syllabus !== null ? r.syllabus : "—",
        "Assessment (/25)": r.assessment !== null ? r.assessment : "—",
        "Discipline (/25)": r.discipline !== null ? r.discipline : "—",
        "Initiative (/5)": r.initiative !== null ? r.initiative : "—",
        "Overall Score (/100)": r.overall,
        // The exported Overall score is always the current calculated
        // number (including a partial, in-progress one) — never replaced by
        // a dash — with Status making clear whether it's still accumulating
        // or fully finalized, exactly matching the on-screen distinction.
        Status: r.evaluated ? "Evaluated" : "In Progress",
      }));
      const ws = XLSX.utils.json_to_sheet(sheetRows);
      ws["!cols"] = [{ wch: 22 }, { wch: 24 }, { wch: 14 }, { wch: 12 }, { wch: 14 }, { wch: 12 }, { wch: 12 }, { wch: 16 }, { wch: 14 }];
      XLSX.utils.book_append_sheet(wb, ws, "Monthly Performance");
    }

    // Summary sheet noting the filters applied to this export.
    const summary = XLSX.utils.aoa_to_sheet([
      ["Pathway Excellence — Report Export"],
      ["Report Type", reportTypeLabel],
      ["Month", monthLabel(mk)],
      ...extraFilterRows,
      ["Generated On", generatedOn],
    ]);
    summary["!cols"] = [{ wch: 16 }, { wch: 36 }];
    XLSX.utils.book_append_sheet(wb, summary, "Summary");

    const fileTypeLabel = type === "trend" ? "Trends" : type === "factor" ? `Factor-${activeFactor.key}` : type === "individual" ? `Individual-${(selectedTeacher?.name || "teacher").replace(/\s+/g, "")}` : type === "term" ? "Term-Summary" : "Monthly";
    XLSX.writeFile(wb, `Pathway-Excellence-${fileTypeLabel}-${mk}.xlsx`);
  }

  return (
    <div className="page">
      <div className="page-head" style={{ justifyContent: "flex-end" }}>
        <div className="page-head-actions">
          <select value={type} onChange={e => setType(e.target.value)}>
            <option value="monthly">Monthly Performance Report</option>
            <option value="factor">Factor-wise Performance Report</option>
            <option value="individual">Individual Teacher Performance</option>
            <option value="term">Term / Year-end Summary</option>
            <option value="trend">Performance Trends</option>
          </select>
          {type === "factor" && (
            <select value={factorKey} onChange={e => setFactorKey(e.target.value)}>
              {REPORT_FACTORS.map(f => <option key={f.key} value={f.key}>{f.label}</option>)}
            </select>
          )}
          {type === "individual" && (
            <SearchableTeacherSelect teachers={active} value={teacherId} onChange={setTeacherId} placeholder="Select teacher…" />
          )}
          {type === "term" && (
            <select value={termSpan} onChange={e => setTermSpan(Number(e.target.value))}>
              <option value={3}>Last 3 Months</option>
              <option value={6}>Last 6 Months</option>
              <option value={12}>Last 12 Months (Year)</option>
            </select>
          )}
          <MonthNav mk={mk} setMk={setMk} />
          <button className="btn btn-ghost" onClick={exportExcel}>Export Excel / Sheet</button>
        </div>
      </div>

      {type === "trend" && (
        <div className="card">
          <h3>School-wide Trend</h3>
          <div style={{ width: "100%", height: 260 }}>
            <ResponsiveContainer>
              <LineChart data={[shiftMonth(mk, -2), shiftMonth(mk, -1), mk].map(m => { const mTeachers = teachersForMonth(data.teachers, m); const evaluatedScores = mTeachers.map(t => calcOverall(data.monthly?.[t.id]?.[m], t, getMonthCriteria(data, m), data, m)).filter(c => c.evaluated).map(c => c.overall); return { month: monthLabel(m), score: evaluatedScores.length ? round1(evaluatedScores.reduce((a, b) => a + b, 0) / evaluatedScores.length) : null }; })}>
                <CartesianGrid strokeDasharray="3 3" stroke="var(--beige-deep)" /><XAxis dataKey="month" fontSize={12} /><YAxis domain={[0, 100]} fontSize={12} />
                <Tooltip contentStyle={{ background: "var(--cream)", border: "1px solid var(--beige-deep)", borderRadius: 12 }} />
                <Line type="monotone" dataKey="score" stroke="var(--terracotta)" strokeWidth={3} dot={{ r: 4 }} connectNulls />
              </LineChart>
            </ResponsiveContainer>
          </div>
        </div>
      )}

      {type === "monthly" && (
        <div className="table-card">
          <table>
            <thead><tr><th>Teacher</th><th>Subjects</th><th>Attendance</th><th>Syllabus</th><th>Assessment</th><th>Discipline</th><th>Initiative</th><th>Overall</th><th>Status</th></tr></thead>
            <tbody>
              {rows.map(r => <tr key={r.id}><td><TeacherIdentity name={r.name} photo={r.profilePhoto} /></td><td>{r.subjects}</td><td>{r.attendance !== null ? `${r.attendance}/20` : "—"}</td><td>{r.syllabus !== null ? `${r.syllabus}/25` : "—"}</td><td>{r.assessment !== null ? `${r.assessment}/25` : "—"}</td><td>{r.discipline !== null ? `${r.discipline}/25` : "—"}</td><td>{r.initiative !== null ? `${r.initiative}/5` : "—"}</td><td><b>{r.overall}</b></td><td>{r.evaluated ? <Badge tone="sage">Evaluated</Badge> : <Badge tone="terracotta">In Progress</Badge>}</td></tr>)}
            </tbody>
          </table>
        </div>
      )}

      {type === "factor" && (
        <div className="table-card">
          <table>
            <thead><tr><th>Teacher</th><th>{activeFactor.label} Score</th></tr></thead>
            <tbody>
              {factorRows.map(r => <tr key={r.id}><td><TeacherIdentity name={r.name} photo={r.profilePhoto} /></td><td>{r.complete ? <><b>{r.score}</b> / {activeFactor.max}</> : "—"}</td></tr>)}
              {!factorRows.length && <tr><td colSpan={2}><EmptyState title="No teachers found" body="Add active teachers in Teacher Management to see this report." /></td></tr>}
            </tbody>
          </table>
        </div>
      )}

      {type === "individual" && (
        selectedTeacher ? (
          <div className="table-card">
            <div style={{ padding: "18px 20px 4px" }}>
              <h3 style={{ margin: 0 }}><TeacherIdentity teacher={selectedTeacher} /></h3>
              <div className="page-note" style={{ margin: "4px 0 0" }}>{monthLabel(mk)}</div>
            </div>
            <table>
              <thead><tr><th>Performance Factor</th><th>Score</th></tr></thead>
              <tbody>
                {REPORT_FACTORS.map(f => <tr key={f.key}><td>{f.label}</td><td>{isFactorComplete(selectedRec, selectedTeacher, f.key, data, mk) ? `${factorScoreOf(selectedCalc.factors, f.key)} / ${f.max}` : "—"}</td></tr>)}
                {/* The Overall row always shows the CURRENT score — even
                    partial/in-progress — never "—"; the Status row right
                    below is what communicates whether that number is final. */}
                <tr><td><b>Overall Monthly Performance Score</b></td><td><b>{selectedCalc.overall} / 100</b></td></tr>
                <tr><td>Status</td><td>{selectedCalc.evaluated ? <Badge tone="sage">Fully Evaluated</Badge> : <Badge tone="terracotta">In Progress</Badge>}</td></tr>
              </tbody>
            </table>
            {selectedRemarks.length > 0 && (
              <div style={{ padding: "4px 20px 20px" }}>
                <div className="chip-editor-label" style={{ marginBottom: 8 }}>Coordinator Remarks</div>
                <div className="mini-list">
                  {selectedRemarks.map((r, i) => (
                    <div className="remark-box" key={i}><b>{r.label}:</b> {r.text}</div>
                  ))}
                </div>
              </div>
            )}
          </div>
        ) : (
          <EmptyState title="No teachers found" body="Add active teachers in Teacher Management to see this report." />
        )
      )}

      {type === "term" && (
        <div className="table-card">
          <div style={{ padding: "18px 20px 4px" }}>
            <h3 style={{ margin: 0 }}>Term / Year-end Summary</h3>
            <div className="page-note" style={{ margin: "4px 0 0" }}>{termRangeLabel} · cumulative averages of each teacher's evaluated months</div>
          </div>
          <table>
            <thead><tr><th>Teacher</th><th>Months Evaluated</th><th>Attendance</th><th>Syllabus</th><th>Assessment</th><th>Discipline</th><th>Initiative</th><th>Overall</th></tr></thead>
            <tbody>
              {termRows.map(r => (
                <tr key={r.id}>
                  <td><TeacherIdentity name={r.name} photo={r.profilePhoto} /></td>
                  <td>{r.monthsEvaluated} / {termSpan}</td>
                  <td>{r.attendance ?? "—"}{r.attendance !== null ? "/20" : ""}</td>
                  <td>{r.syllabus ?? "—"}{r.syllabus !== null ? "/25" : ""}</td>
                  <td>{r.assessment ?? "—"}{r.assessment !== null ? "/25" : ""}</td>
                  <td>{r.discipline ?? "—"}{r.discipline !== null ? "/25" : ""}</td>
                  <td>{r.initiative ?? "—"}{r.initiative !== null ? "/5" : ""}</td>
                  <td><b>{r.overall ?? "No data yet"}</b></td>
                </tr>
              ))}
              {!termRows.length && <tr><td colSpan={8}><EmptyState title="No teachers found" body="Add active teachers in Teacher Management to see this report." /></td></tr>}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/* --------- Audit Log (Principal + Coordinator, read-only) ---------
   Purely a viewer over data.auditLog. There is no edit or delete affordance
   anywhere on this page — entries are appended only, from inside the various
   mutate() calls elsewhere in the app via the shared logAction() helper.
   Not reachable by the Teacher role: no NAV entry and no RoutedPage case
   exist for it under role === "teacher". */
function AuditLogPage({ data }) {
  const entries = data.auditLog || [];
  return (
    <div className="page">
      <p className="page-note">A read-only record of evaluation-related actions performed by Coordinators — attendance, syllabus, assessment, classroom observation, initiative, club activity, and teacher management. Entries cannot be edited or removed.</p>
      <div className="table-card">
        <table>
          <thead><tr><th>Date</th><th>Time</th><th>Performed By</th><th>Action</th><th>Previous Value</th><th>New Value</th></tr></thead>
          <tbody>
            {entries.map(e => (
              <tr key={e.id}>
                <td>{formatDateDisplay(e.date)}</td>
                <td>{e.time}</td>
                <td>{e.actorName || "—"} {e.actorRole && <span className="hint">({e.actorRole[0].toUpperCase() + e.actorRole.slice(1)})</span>}</td>
                <td>{e.action}</td>
                <td>{e.previousValue ?? "—"}</td>
                <td>{e.newValue ?? "—"}</td>
              </tr>
            ))}
            {!entries.length && <tr><td colSpan={6}><EmptyState title="No activity yet" body="Actions performed by Coordinators — attendance, evaluations, observations, and teacher records — will appear here as they happen." /></td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/* --------- Settings (shared) --------- */

async function encodeProfilePhoto(file) {
  if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) {
    throw new Error("Choose a JPEG, PNG, or WebP image.");
  }
  if (file.size > 10 * 1024 * 1024) throw new Error("Choose an image smaller than 10 MB.");
  if (typeof createImageBitmap !== "function") throw new Error("This browser cannot process profile photos.");

  const image = await createImageBitmap(file);
  try {
    const scale = Math.min(1, 320 / Math.max(image.width, image.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Could not process this image.");
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    let photo = canvas.toDataURL("image/webp", 0.82);
    if (photo.length > 500_000) photo = canvas.toDataURL("image/jpeg", 0.72);
    if (photo.length > 500_000) throw new Error("This image is too detailed to upload. Choose a smaller image.");
    return photo;
  } finally {
    image.close();
  }
}

function SettingsPage({ data, mutate, user, onProfilePhotoChange }) {
  const [current, setCurrent] = useState(""); const [next, setNext] = useState(""); const [confirm, setConfirm] = useState("");
  const [msg, setMsg] = useState(""); const [err, setErr] = useState("");
  const [passwordBusy, setPasswordBusy] = useState(false);
  const [profilePhotoBusy, setProfilePhotoBusy] = useState(false);
  const [profilePhotoError, setProfilePhotoError] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);
  const [cleared, setCleared] = useState(false);
  const [principalEmail, setPrincipalEmail] = useState(data.principal?.email || "");
  const [backupMessage, setBackupMessage] = useState("");

  function exportBackup() {
    const backup = JSON.parse(JSON.stringify(data));
    if (backup.principal) delete backup.principal.password;
    for (const account of [...(backup.coordinators || []), ...(backup.teachers || [])]) delete account.password;
    const blob = new Blob([JSON.stringify({ format: "pathway-excellence-backup", version: 1, exportedAt: new Date().toISOString(), data: backup }, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url; link.download = `pathway-excellence-backup-${todayISO()}.json`; link.click();
    URL.revokeObjectURL(url);
    setBackupMessage("Backup downloaded. Passwords are excluded for safety.");
  }

  async function importBackup(event) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      const incoming = parsed?.format === "pathway-excellence-backup" ? parsed.data : parsed;
      if (!incoming || !incoming.principal || !Array.isArray(incoming.coordinators) || !Array.isArray(incoming.teachers) || !incoming.monthly || !Array.isArray(incoming.holidays)) {
        throw new Error("This file is not a valid Pathway Excellence backup.");
      }
      if (!window.confirm("Importing this backup will replace the saved school data in this browser. Continue?")) return;
      const mergeAccounts = (items, existing) => items.map(item => {
        const old = existing.find(account => account.id === item.id || account.username === item.username);
        return { ...item, password: old?.password || item.password || "" };
      });
      const restored = {
        ...incoming,
        principal: { ...incoming.principal, password: data.principal?.password || incoming.principal.password || "" },
        coordinators: mergeAccounts(incoming.coordinators, data.coordinators || []),
        teachers: mergeAccounts(incoming.teachers, data.teachers || []),
      };
      mutate(d => { for (const key of Object.keys(d)) delete d[key]; Object.assign(d, restored); });
      setBackupMessage("Backup imported. The restored data will be saved by this browser.");
    } catch (e) {
      setBackupMessage(e.message || "Couldn't read that backup file.");
    }
  }

  function savePrincipalEmail() {
    const email = principalEmail.trim();
    if (!EMAIL_PATTERN.test(email)) { setErr("Enter a valid Principal email address."); return; }
    mutate(d => { d.principal.email = email; });
    setErr(""); setMsg("Email address updated.");
  }

  async function submit(e) {
    if (e && e.preventDefault) e.preventDefault();
    setErr(""); setMsg("");
    if (!next || !PASSWORD_RULES.every(rule => rule.test(next))) return setErr("New password must be at least 8 characters and include a letter and a number.");
    if (next !== confirm) return setErr("New password and confirmation do not match.");
    if (BACKEND_MODE) {
      setPasswordBusy(true);
      try {
        await auth.authStateReady();
        const firebaseUser = auth.currentUser;
        if (!firebaseUser?.email) {
          throw new Error("Your authentication session is unavailable. Sign out and sign in again before changing your password.");
        }
        const credential = EmailAuthProvider.credential(firebaseUser.email, current);
        await reauthenticateWithCredential(firebaseUser, credential);
        await updatePassword(firebaseUser, next);
        setMsg("Password updated successfully.");
        setCurrent(""); setNext(""); setConfirm("");
      } catch (error) {
        if (error.code === "auth/invalid-credential" || error.code === "auth/wrong-password") {
          setErr("Current password is incorrect.");
        } else {
          setErr(error.message || "Couldn't update your password.");
        }
      } finally {
        setPasswordBusy(false);
      }
      return;
    }
    let record;
    if (user.role === "principal") record = data.principal;
    else if (user.role === "coordinator") record = data.coordinators.find(c => c.username === user.username);
    else record = data.teachers.find(t => t.username === user.username);
    if (!record || record.password !== current) return setErr("Current password is incorrect.");
    mutate(d => {
      if (user.role === "principal") d.principal.password = next;
      else if (user.role === "coordinator") d.coordinators.find(c => c.username === user.username).password = next;
      else d.teachers.find(t => t.username === user.username).password = next;
    });
    setMsg("Password updated successfully."); setCurrent(""); setNext(""); setConfirm("");
  }

  // Wipes every teacher-related record in the system — active and archived
  // teachers, all monthly performance data (attendance, syllabus, assessment,
  // classroom observation, initiative), club activity logs, leaderboard /
  // reward history, and the Activity/Audit Log (this is testing/dummy-data
  // cleanup, so the log of actions taken against that dummy data is cleared
  // too). Principal/Coordinator/Teacher login accounts, assessment criteria
  // templates, and discipline criteria templates are configuration, not
  // teacher records, so they're left intact.
  function clearAllTeacherData() {
    mutate(d => {
      d.teachers = [];
      d.monthly = {};
      d.clubLog = [];
      d.leaderboard = {};
      d.reward = {};
      d.auditLog = [];
      d.holidays = []; // school holidays are attendance data too — don't leave stale ones behind
    });
    setConfirmClear(false);
    setCleared(true);
    setTimeout(() => setCleared(false), 3000);
  }

  // My Profile — display only, read from the logged-in account's own record.
  // The role is whatever the account is; nothing here is editable, and the
  // password is never read or shown.
  const profileRecord = user.role === "principal" ? data.principal
    : user.role === "coordinator" ? data.coordinators.find(c => c.id === user.id || c.username === user.username)
    : data.teachers.find(t => t.id === user.id || t.username === user.username);
  const profilePhoto = BACKEND_MODE ? user.profilePhoto : (profileRecord?.profilePhoto || user.profilePhoto || null);
  async function saveProfilePhoto(photo) {
    setProfilePhotoBusy(true);
    setProfilePhotoError("");
    try {
      if (BACKEND_MODE) {
        await backendRequest("/profile/photo", { method: "PUT", body: JSON.stringify({ photo }) });
      } else {
        if (!profileRecord) throw new Error("Your account profile could not be found.");
        mutate(d => {
          const record = user.role === "principal" ? d.principal
            : user.role === "coordinator" ? d.coordinators.find(c => c.id === user.id || c.username === user.username)
            : d.teachers.find(t => t.id === user.id || t.username === user.username);
          if (record) record.profilePhoto = photo;
        });
      }
      onProfilePhotoChange(photo);
    } catch (error) {
      setProfilePhotoError(error.message || "Could not save your profile photo.");
    } finally {
      setProfilePhotoBusy(false);
    }
  }
  async function handleProfilePhotoFile(event) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      const photo = await encodeProfilePhoto(file);
      await saveProfilePhoto(photo);
    } catch (error) {
      setProfilePhotoError(error.message || "Could not process this image.");
    }
  }
  const profileRows = [
    ["Name", profileRecord?.name || user.name],
    ["Username", profileRecord?.username || user.username],
    ["Role / Designation", user.role === "principal" ? "Principal" : user.role === "coordinator" ? "Coordinator" : "Teacher"],
    ["Registered Email", profileRecord?.email || "Not registered yet"],
  ];

  return (
    <div className="page">
      <div className="card" style={{ maxWidth: 460 }}>
        <h3>My Profile</h3>
        <div className="profile-photo-control">
          <Avatar name={profileRecord?.name || user.name} photo={profilePhoto} className="avatar-lg" />
          <div className="profile-photo-actions">
            <label className="btn btn-ghost">
              {profilePhotoBusy ? "Saving…" : profilePhoto ? "Change Photo" : "Upload Photo"}
              <input type="file" accept="image/jpeg,image/png,image/webp" onChange={handleProfilePhotoFile} disabled={profilePhotoBusy} />
            </label>
            <span className="hint">Optional · JPEG, PNG, or WebP · max 10 MB</span>
            {profilePhoto && <button className="row-action-btn row-action-btn-danger" type="button" onClick={() => saveProfilePhoto(null)} disabled={profilePhotoBusy}>Remove Photo</button>}
          </div>
          {profilePhotoError && <div className="form-error" role="alert">{profilePhotoError}</div>}
        </div>
        <dl className="profile-rows">
          {profileRows.map(([label, value]) => (
            <div key={label} className="profile-row"><dt>{label}</dt><dd>{value}</dd></div>
          ))}
        </dl>
        {user.role === "principal" && (
          <div className="form-grid" style={{ gridTemplateColumns: "1fr", marginTop: 14 }}>
            <label>Principal email address<input type="email" value={principalEmail} onChange={e => setPrincipalEmail(e.target.value)} placeholder="principal@school.org" autoComplete="email" /></label>
            {err && <div className="form-error">{err}</div>}
            {msg && <div className="form-success">✓ {msg}</div>}
            <button className="btn btn-primary" type="button" onClick={savePrincipalEmail}>Save Email</button>
          </div>
        )}
      </div>

      <div className="card" style={{ maxWidth: 460 }}>
        <h3>Data Backup</h3>
        <p className="page-note" style={{ margin: "-4px 0 14px" }}>Download a copy of the school data available to your account or restore a previous backup. Passwords are not included.</p>
        <div className="page-head-actions">
          <button className="btn btn-primary" type="button" onClick={exportBackup}>Download Backup</button>
          {user.role !== "teacher" && <label className="btn btn-ghost" style={{ cursor: "pointer" }}>Import Backup<input type="file" accept="application/json,.json" onChange={importBackup} style={{ display: "none" }} /></label>}
        </div>
        {backupMessage && <div className="form-success" style={{ marginTop: 12 }}>{backupMessage}</div>}
      </div>

      <div className="card" style={{ maxWidth: 460 }}>
        <h3>Change Password</h3>
        <div className="form-grid" style={{ gridTemplateColumns: "1fr" }}>
          <label>Current Password<PasswordField value={current} onChange={e => setCurrent(e.target.value)} onKeyDown={e => { if (e.key === "Enter") submit(e); }} /></label>
          <label>New Password<PasswordField value={next} onChange={e => setNext(e.target.value)} onKeyDown={e => { if (e.key === "Enter") submit(e); }} /></label>
          <label>Confirm New Password<PasswordField value={confirm} onChange={e => setConfirm(e.target.value)} onKeyDown={e => { if (e.key === "Enter") submit(e); }} /></label>
          {err && <div className="form-error">{err}</div>}
          {msg && <div className="form-success">✓ {msg}</div>}
          <button className="btn btn-primary" type="button" onClick={submit} disabled={passwordBusy}>{passwordBusy ? "Updating…" : "Update Password"}</button>
        </div>
      </div>

      {user.role === "coordinator" && (
        <div className="card" style={{ maxWidth: 460 }}>
          <h3>Clear All Teacher Data</h3>
          <p className="page-note" style={{ margin: "-4px 0 14px" }}>
            Permanently removes every active and archived teacher, along with all attendance, syllabus, assessment,
            classroom observation, initiative, club activity, monthly performance, leaderboard/reward records, and
            the Activity/Audit Log. Use this to wipe sample/demo data before entering real teachers.
          </p>
          {cleared && <div className="form-success" style={{ marginBottom: 12 }}>✓ All teacher data has been cleared.</div>}
          <button className="btn btn-ghost" style={{ color: "var(--rose-deep)" }} onClick={() => setConfirmClear(true)}>Clear All Data</button>
        </div>
      )}

      {confirmClear && (
        <Modal title="Clear All Teacher Data" onClose={() => setConfirmClear(false)}>
          <p style={{ margin: "0 0 18px", fontSize: 13.5, lineHeight: 1.6 }}>
            This will permanently delete all teacher data, historical records, and the Activity/Audit Log. This action cannot be undone. Are you sure you want to continue?
          </p>
          <div className="modal-actions">
            <button className="btn btn-ghost" onClick={() => setConfirmClear(false)}>Cancel</button>
            <button className="btn btn-primary" style={{ background: "var(--rose-deep)" }} onClick={clearAllTeacherData}>Clear All Data</button>
          </div>
        </Modal>
      )}
    </div>
  );
}

/* ============================== TEACHER PAGES ============================= */

function TeacherDashboard({ data, teacher }) {
  const mk = currentMonthKey();
  const rec = data.monthly?.[teacher.id]?.[mk];
  const { overall, factors, evaluated } = calcOverall(rec, teacher, getMonthCriteria(data, mk), data, mk);
  const st = statusLabel(overall);
  const reward = data.reward?.[mk];
  const lb = data.leaderboard?.[mk];
  // Always recompute from the live monthly records — never read a frozen
  // snapshot — so a later score correction is reflected immediately here too.
  const liveTop3 = lb?.released ? computeTop3(data.teachers, data.monthly, mk, getMonthCriteria(data, mk), data) : [];

  return (
    <div className="page">
      <div className="hero-card hero-card-decor">
        <span className="hero-sparkle hero-sparkle-1">✦</span>
        <span className="hero-sparkle hero-sparkle-2">✧</span>
        <span className="hero-sparkle hero-sparkle-3">✦</span>
        <div>
          <div className="hero-eyebrow">Welcome back, <TeacherIdentity name={teacher.name.split(" ")[0]} photo={teacher.profilePhoto} /> ✨</div>
          <h2>Here's your performance snapshot.</h2>
        </div>
        <div className="hero-badge">{monthLabel(mk)}</div>
      </div>

      <div className="teacher-hero">
        <ScoreRing value={overall} size={160} stroke={13} label={evaluated ? st.label : "In Progress"} />
        <div className="factor-bars" style={{ flex: 1 }}>
          <FactorBar label="Attendance" value={factors.attendance.score20} max={20} incomplete={!isFactorComplete(rec, teacher, "attendance", data, mk)} />
          <FactorBar label="Syllabus" value={factors.syllabus.score25} max={25} incomplete={!isFactorComplete(rec, teacher, "syllabus", data, mk)} />
          <FactorBar label="Assessment" value={factors.assessment.score25} max={25} incomplete={!isFactorComplete(rec, teacher, "assessment", data, mk)} />
          <FactorBar label="Classroom Management" value={factors.discipline.score25} max={25} incomplete={!isFactorComplete(rec, teacher, "discipline", data, mk)} />
          <FactorBar label="Initiative" value={factors.initiative.score5} max={5} incomplete={!isFactorComplete(rec, teacher, "initiative", data, mk)} />
        </div>
      </div>

      {(reward?.released || lb?.released) && (
        <div className="reward-leaderboard-row">
          {reward?.released && <div className="reward-col"><RewardCoupon name={reward.name} /></div>}
          {lb?.released && (
            <div className="leaderboard-col">
              <div className="card">
                <h3>🏆 This Month's Leaderboard</h3>
                <div className="mini-list mini-list-medals">
                  {liveTop3.map(s => <div className="mini-row" data-position={s.position} key={s.teacherId}><span className="mini-rank">{POSITION_MEDAL[s.position]}</span><span className="mini-name">{s.name}</span><span className="mini-score">{s.score}</span></div>)}
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function RewardCoupon({ name }) {
  return (
    <div className="reward-coupon">
      <div className="reward-coupon-inner">
        <LeafSprig className="reward-coupon-leaf" />
        <div className="reward-coupon-eyebrow"><span className="reward-coupon-trophy">🏆</span> Monthly Top Performer Reward</div>
        <div className="reward-coupon-divider"><span className="reward-coupon-line" /><span className="reward-coupon-dot">✦</span><span className="reward-coupon-line" /></div>
        <div className="reward-coupon-name">{name}</div>
        <div className="reward-coupon-foot">✦ Awarded to this month's Top Performer</div>
      </div>
    </div>
  );
}

function TeacherProfilePage({ teacher }) {
  return (
    <div className="page">
      <div className="card profile-view">
        <div className="profile-head">
          <div>
            <div className="profile-name"><Avatar name={teacher.name} photo={teacher.profilePhoto} className="avatar-sm" /><span>{teacher.name}</span></div>
            <div className="profile-sub">{teacher.subjects.join(", ") || "Teacher"}</div>
            <div className="profile-classes">{teacher.classes.length ? teacher.classes.map(c => <Badge key={c} tone="lavender">{c}</Badge>) : <span className="hint">No classes assigned</span>}</div>
          </div>
        </div>
        <div className="form-grid" style={{ marginTop: 20 }}>
          <label>Username<input value={teacher.username} disabled /></label>
          <label>Status<input value={teacher.active ? "Active" : "Deactivated"} disabled /></label>
        </div>
      </div>
    </div>
  );
}

function TeacherAttendancePage({ data, teacher }) {
  const [mk, setMk] = useState(currentMonthKey());
  const attendance = data.monthly?.[teacher.id]?.[mk]?.attendance || {};
  const stats = calcAttendance(attendance);
  const dim = daysInMonth(mk);
  return (
    <div className="page">
      <div className="page-head" style={{ justifyContent: "flex-end" }}><MonthNav mk={mk} setMk={setMk} /></div>
      <div className="two-col">
        <div className="card"><div className="mini-stat"><div className="mini-stat-value">{stats.percentage ?? "—"}{stats.percentage !== null ? "%" : ""}</div><div className="mini-stat-label">Attendance Percentage</div></div></div>
        <div className="card"><div className="mini-stat"><div className="mini-stat-value">{stats.score20}/20</div><div className="mini-stat-label">Attendance Points</div></div></div>
      </div>
      <div className="card">
        <div className="legend">{ATTENDANCE_STATUSES.map(s => <span key={s.code} className="legend-item">{s.emoji} {s.label}</span>)}</div>
        <div className="calendar-grid">
          <CalendarHeadCells mk={mk} />
          {Array.from({ length: dim }, (_, i) => i + 1).map(day => {
            const dateStr = mk + "-" + String(day).padStart(2, "0");
            const st = attendance[dateStr] ? ATT_MAP[attendance[dateStr]] : null;
            const dayIsHoliday = isHoliday(data.holidays, dateStr);
            return <div key={day} className={"cal-tile" + (dayIsHoliday ? " cal-tile-holiday" : "")} style={dayIsHoliday ? undefined : { background: st ? st.color + "33" : undefined, borderColor: st ? st.color : undefined }} title={dayIsHoliday ? (isSunday(dateStr) ? "Sunday — Holiday" : "School Holiday") : st?.label}><span className="cal-day">{day}</span><span className="cal-emoji">{dayIsHoliday ? "🏖️" : st ? st.emoji : "·"}</span></div>;
          })}
        </div>
      </div>
    </div>
  );
}

function TeacherSyllabusPage({ data, teacher }) {
  const [mk, setMk] = useState(currentMonthKey());
  const rec = data.monthly?.[teacher.id]?.[mk];
  const currentAssignments = teacher.assignments.length ? teacher.assignments : [{ id: "gen", class: "General", subject: teacher.subjects[0] || "Activity" }];
  const rows = reconcileAssignmentRows(rec?.syllabus, currentAssignments, "syl_", () => ({ planned: 0, completed: 0 })).visible;
  // Score from the SAME inputs calcOverall uses for this exact
  // teacher/month everywhere else (dashboard, reports, exports): the raw
  // stored syllabus rows plus the teacher, so rowsForScoring applies the
  // identical reconciliation rule (drop a current assignment's own
  // superseded-by-re-add orphan, but keep a genuinely-removed assignment's
  // already-evaluated historical row). Calling calcSyllabus(rows) with only
  // the pre-filtered current-assignment rows and no teacher — the previous
  // behavior here — silently dropped that second category too, so a
  // teacher's own Syllabus score could read differently here than it does
  // on the Coordinator/Principal side for the very same month. The table
  // below still renders from `rows` (current assignments only), which is
  // the right scope for what a teacher should see listed as their classes.
  const s = calcSyllabus(rec?.syllabus, teacher);
  const fullyEntered = isSyllabusFullyEntered(rec, teacher);
  // The score (above) can include an already-evaluated row for a class
  // assignment that has since been removed/renamed, which isn't in the table
  // below. Flag that, and only that, so the number isn't a mystery.
  const visibleKeys = new Set(rows.map(r => `${r.class}\u0000${r.subject}`));
  const includesPast = rowsForScoring(rec?.syllabus, teacher, "syl_")
    .some(r => !visibleKeys.has(`${r.class}\u0000${r.subject}`) && !(r.planned === 0 && r.completed === 0));
  return (
    <div className="page">
      <div className="page-head" style={{ justifyContent: "flex-end" }}><MonthNav mk={mk} setMk={setMk} /></div>
      <div className="card"><div className="mini-stat"><div className="mini-stat-value">{fullyEntered ? `${s.score25}/25` : "Not Evaluated Yet"}</div><div className="mini-stat-label">{fullyEntered ? (s.percentage !== null ? s.percentage + "% completed" : "") : "Awaiting entry from your Coordinator"}</div>{fullyEntered && includesPast && <div className="hint" style={{ marginTop: 4 }}>Score includes past assignments</div>}</div></div>
      <div className="table-card">
        <table><thead><tr><th>Class</th><th>Subject</th><th>Planned</th><th>Completed</th><th>%</th></tr></thead>
          <tbody>{rows.map(r => <tr key={r.id}><td>{r.class}</td><td>{r.subject}</td><td>{r.planned}</td><td>{r.completed}</td><td>{r.planned === 0 && r.completed === 0 ? <span className="hint">Not Evaluated Yet</span> : `${round1(r.planned ? (r.completed / r.planned) * 100 : 0)}%`}</td></tr>)}
            {!rows.length && <tr><td colSpan={5}><EmptyState title="Not entered yet" body="Your Coordinator hasn't logged this month's syllabus data." /></td></tr>}</tbody>
        </table>
      </div>
    </div>
  );
}

function TeacherAssessmentPage({ data, teacher }) {
  const [mk, setMk] = useState(currentMonthKey());
  const rec = data.monthly?.[teacher.id]?.[mk];
  // Read-only view, so it shows exactly what this month was actually scored
  // against — the record's frozen criteria snapshot once one exists, not
  // whatever the live Manage Criteria list contains today.
  const critList = criteriaListFor(rec, teacher, getMonthCriteria(data, mk));
  const rows = teacher.role === "activity"
    ? [{ class: "General", subject: teacher.subjects.join(", "), marks: rec?.assessmentGeneral?.marks || {}, touched: !!rec?.assessmentGeneral?.touched }]
    : reconcileAssignmentRows(rec?.assessment, teacher.assignments || [], "asm_", () => ({ marks: {}, touched: false })).visible;
  const a = calcAssessment(rec, teacher, getMonthCriteria(data, mk));
  const fullyEntered = isAssessmentFullyEntered(rec, teacher);
  return (
    <div className="page">
      <div className="page-head" style={{ justifyContent: "flex-end" }}><MonthNav mk={mk} setMk={setMk} /></div>
      <div className="card"><div className="mini-stat"><div className="mini-stat-value">{fullyEntered ? `${a.score25}/25` : "Not Evaluated Yet"}</div><div className="mini-stat-label">{fullyEntered ? (a.percentage !== null ? a.percentage + "% of criteria met" : "") : "Awaiting entry from your Coordinator"}</div></div></div>
      <div className="table-card">
        <table><thead><tr><th>Class · Subject</th>{critList.map(c => <th key={c}>{c}</th>)}<th>Score</th></tr></thead>
          <tbody>{rows.map((r, i) => <tr key={i}><td>{r.class} · {r.subject}</td>{critList.map(c => <td key={c}>{r.marks?.[c] ? "✓" : "✕"}</td>)}<td>{r.touched ? `${assessmentRowPercentage(r, critList)}%` : <span className="hint">Not Evaluated Yet</span>}</td></tr>)}
            {!rows.length && <tr><td colSpan={critList.length + 2}><EmptyState title="Not entered yet" body="Your Coordinator hasn't logged this month's assessment data." /></td></tr>}</tbody>
        </table>
      </div>
    </div>
  );
}

function TeacherClassroomPage({ data, teacher }) {
  const [mk, setMk] = useState(currentMonthKey());
  const rec = data.monthly?.[teacher.id]?.[mk];
  const observations = rec?.discipline?.observations || [];
  const initiativeEntries = rec?.initiative?.entries || [];
  return (
    <div className="page">
      <div className="page-head" style={{ justifyContent: "flex-end" }}><MonthNav mk={mk} setMk={setMk} /></div>
      {observations.map(o => (
        <div className="card observation-card" key={o.id}>
          <div className="observation-head"><b>{formatDateDisplay(o.date)}</b></div>
          <div className="rating-grid">{Object.entries(o.ratings).map(([c, v]) => <div key={c} className="rating-row"><span>{c}</span><span className="rating-value">{v} · {RATING_LABELS[v]}</span></div>)}</div>
          {o.remark && <div className="remark-box">"{o.remark}"</div>}
        </div>
      ))}
      {!observations.length && <EmptyState title="No observation yet" body="Your Coordinator hasn't logged a classroom observation this month." />}
      <h3 className="section-title">Responsibility &amp; Initiative</h3>
      {initiativeEntries.slice().reverse().map(e => (
        <div className="card observation-card" key={e.id}>
          <div className="observation-head"><b>{formatDateDisplay(e.date)}</b></div>
          <div className="rating-grid">
            <div className="rating-row"><span>Soft Board Maintenance</span><span className="rating-value">{e.softboard} · {RATING_LABELS[e.softboard]}</span></div>
            <div className="rating-row"><span>Teacher Initiative &amp; Participation</span><span className="rating-value">{e.participation} · {RATING_LABELS[e.participation]}</span></div>
          </div>
          {e.remark && <div className="remark-box">"{e.remark}"</div>}
        </div>
      ))}
      {!initiativeEntries.length && <EmptyState title="No entry yet" body="Your Coordinator hasn't logged a Responsibility & Initiative entry this month." />}
    </div>
  );
}

function TeacherClubPage({ data, teacher }) {
  const logs = data.clubLog.filter(l => l.teacherId === teacher.id && isTeacherActiveInMonth(teacher, l.date.slice(0, 7))).sort((a, b) => b.date.localeCompare(a.date));
  return (
    <div className="page">
      <p className="page-note">This is purely informational and does not affect your performance score.</p>
      <div className="card-grid">
        {logs.map(l => (
          <div className="card" key={l.id}>
            <div className="teacher-card-name">{l.activity}</div>
            <div className="teacher-card-sub">Extra Class — {formatDateDisplay(l.date)}</div>
            {l.status === "conducted" ? <Badge tone="sage">✓ Conducted</Badge> : <Badge tone="rose">✕ Not Conducted</Badge>}
            {l.remark && <div className="remark-box">"{l.remark}"</div>}
          </div>
        ))}
        {!logs.length && <EmptyState title="No club activity yet" body="Your assigned activities will appear here once logged." />}
      </div>
    </div>
  );
}

function TeacherHistoryPage({ data, teacher }) {
  const [openMk, setOpenMk] = useState(null);
  const months = Object.keys(data.monthly?.[teacher.id] || {}).filter(m => isTeacherActiveInMonth(teacher, m)).sort().reverse();
  return (
    <div className="page">
      <div className="history-list">
        {months.map(m => {
          const rec = data.monthly[teacher.id][m];
          const { overall, factors, evaluated } = calcOverall(rec, teacher, getMonthCriteria(data, m), data, m);
          const st = statusLabel(overall);
          return (
            <div
              className="history-card"
              key={m}
              onClick={() => setOpenMk(m)}
              role="button"
              tabIndex={0}
              aria-label={`View details for ${monthLabel(m)}`}
              onKeyDown={e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setOpenMk(m); } }}
            >
              {/* A month missing one or more required evaluation components is
                  clearly marked "In Progress" — but the current accumulated
                  score (from whatever HAS been entered) stays visible right
                  alongside it, rather than being hidden. Partial score =
                  current progress; evaluated = fully completed evaluation —
                  these are shown together, never one in place of the other. */}
              <div className="history-card-top"><span className="history-month">{monthLabel(m)}</span>
                {evaluated ? <Badge tone={st.tone}>{st.label}</Badge> : <Badge tone="terracotta">In Progress</Badge>}
              </div>
              <div className="history-score">{overall} <span>/ 100</span></div>
              {!evaluated && <div className="hint" style={{ margin: "-6px 0 4px" }}>Current progress — not yet fully evaluated</div>}
              <div className="history-factors">
                <span>Attendance · {factors.attendance.percentage !== null ? `${factors.attendance.percentage}%` : "—"}</span>
                <span>Syllabus · {factors.syllabus.percentage !== null ? `${factors.syllabus.percentage}%` : "—"}</span>
                <span>Assessment · {factors.assessment.percentage !== null ? `${factors.assessment.percentage}%` : "—"}</span>
                <span>Discipline · {factors.discipline.avgRating ?? "—"}/5</span>
                <span>Initiative · {factors.initiative.avg ?? "—"}/5</span>
              </div>
            </div>
          );
        })}
        {!months.length && <EmptyState title="No history yet" body="Your monthly records will build up over time." />}
      </div>
      {openMk && <Modal title={monthLabel(openMk)} onClose={() => setOpenMk(null)} wide><TeacherProfileView data={data} teacher={teacher} mkDefault={openMk} /></Modal>}
    </div>
  );
}

function TeacherLeaderboardPage({ data, teacher }) {
  const [mk, setMk] = useState(currentMonthKey());
  const lb = data.leaderboard?.[mk];
  let position = 0;
  let lastScore = null;
  const publicTop3 = lb?.released
    ? (lb.publishedTop3 || [])
      .filter(s => !data.teachers.some(t => t.id === s.teacherId && t.deleted))
      .map(s => {
        if (lastScore === null || s.score !== lastScore) { position += 1; lastScore = s.score; }
        return { ...s, position };
      })
    : [];
  return (
    <div className="page">
      <div className="page-head" style={{ justifyContent: "flex-end" }}><MonthNav mk={mk} setMk={setMk} /></div>
      {lb?.released && publicTop3.length ? (
        <div className="card">
          <div className="mini-list mini-list-medals">
            {publicTop3.map(s => (
              <div className={"mini-row" + (s.teacherId === teacher.id ? " mini-row-self" : "")} data-position={s.position} key={s.teacherId}>
                <span className="mini-rank">{POSITION_MEDAL[s.position]}</span><span className="mini-name">{s.name}</span><span className="mini-score">{s.score}</span>
              </div>
            ))}
          </div>
        </div>
      ) : <EmptyState title={lb?.released ? (lb.publishedTop3 ? "No eligible teachers ranked" : "Leaderboard needs republishing") : "Not released yet"} body={lb?.released ? (lb.publishedTop3 ? "There are no eligible teachers in this published leaderboard." : "The Coordinator can republish this month's leaderboard to share the latest top three.") : "The Coordinator hasn't released this month's leaderboard."} />}
    </div>
  );
}

/* ============================== GLOBAL STYLE =============================== */

function GlobalStyle() {
  return (
    <style>{`
      @import url('https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,400;9..144,500;9..144,600;9..144,700&family=Inter:wght@400;500;600;700&family=Space+Grotesk:wght@500;600;700&family=Dancing+Script:wght@600;700&display=swap');

      :root {
        /* Warm cream — primary page background family */
        --cream: #F8F3E8;
        --cream-deep: #F0E8D6;
        /* Soft neutral (supporting, ~5%) — borders, chips, quiet dividers */
        --beige: #F1E9D8;
        --beige-deep: #E3D6BE;
        --taupe: #B9A088;
        /* Matcha — secondary accent (~25%): success states, progress, hovers */
        --sage: #BAD797;
        --sage-deep: #4F7A38;
        /* Soft cherry tint — supporting warm accent for gradients/badges */
        --blush: #E8B9C6;
        --rose: #E3B7C4;
        --rose-deep: #8C1F44;
        /* Cherry — primary accent (~10%): buttons, active states, key numbers */
        --terracotta: #670626;
        --terracotta-deep: #47041B;
        /* Muted cherry-rose — secondary decorative accent (avatars, "Good" tier) */
        --lavender: #C98FA0;
        --lavender-deep: #7A2E45;
        --charcoal: #3A2E30;
        --charcoal-soft: #6B5B5E;
        /* The whole palette is a light theme. Declaring it stops browsers on
           machines set to a dark OS/browser appearance from rendering native
           form controls (and their default text colour) for a dark page. */
        color-scheme: light;
      }
      * { box-sizing: border-box; }
      /* Form controls do NOT inherit colour or font from their parent — each
         browser/OS supplies its own default (e.g. white "fieldtext" when the
         system is in dark mode). Any control styled with a transparent or
         custom background but no explicit colour therefore showed unreadable
         text on some computers. Make every control take the app's text colour
         and font by default; specific classes below still override this. */
      input, select, textarea, button { font-family: inherit; color: inherit; caret-color: var(--terracotta); }
      input::placeholder, textarea::placeholder { color: var(--charcoal-soft); opacity: .75; }
      input:disabled, select:disabled, textarea:disabled { color: var(--charcoal-soft); opacity: 1; -webkit-text-fill-color: var(--charcoal-soft); }
      body, html, #root { height: 100%; width: 100%; margin: 0; padding: 0; overflow-x: hidden; }
      .app-shell, .login-screen, .boot-screen { font-family: 'Inter', sans-serif; color: var(--charcoal); }
      h1, h2, h3, h4, .hero-eyebrow { font-family: 'Fraunces', serif; }
      .num, .stat-value, .score-ring-value, .mini-score, .history-score, .reward-coupon-name { font-family: 'Space Grotesk', sans-serif; }

      /* ---------- motion language: soft, smooth, short, subtle ---------- */
      @keyframes fadeInUp { from { opacity: 0; transform: translateY(10px); } to { opacity: 1; transform: translateY(0); } }
      @keyframes fadeIn2 { from { opacity: 0; } to { opacity: 1; } }
      @keyframes gentlePop { 0% { opacity: 0; transform: scale(.85); } 60% { opacity: 1; transform: scale(1.06); } 100% { opacity: 1; transform: scale(1); } }
      @keyframes sparklePop { 0% { opacity: 0; transform: scale(.4) rotate(-8deg); } 40% { opacity: 1; transform: scale(1.15) rotate(4deg); } 70% { transform: scale(.95) rotate(0deg); } 100% { opacity: .9; transform: scale(1) rotate(0deg); } }
      .page { animation: fadeInUp .45s cubic-bezier(.22,1,.36,1); }
      .topbar h1 { animation: fadeInUp .4s cubic-bezier(.22,1,.36,1); }
      .topbar p { animation: fadeInUp .45s cubic-bezier(.22,1,.36,1) .05s backwards; }
      .stat-grid > .stat-card,
      .card-grid > .teacher-card,
      .history-list > .history-card { animation: fadeInUp .5s cubic-bezier(.22,1,.36,1) backwards; }
      .stat-grid > .stat-card:nth-child(1) { animation-delay: .02s; }
      .stat-grid > .stat-card:nth-child(2) { animation-delay: .08s; }
      .stat-grid > .stat-card:nth-child(3) { animation-delay: .14s; }
      .stat-grid > .stat-card:nth-child(4) { animation-delay: .2s; }
      .card-grid > .teacher-card:nth-child(1) { animation-delay: .02s; }
      .card-grid > .teacher-card:nth-child(2) { animation-delay: .07s; }
      .card-grid > .teacher-card:nth-child(3) { animation-delay: .12s; }
      .card-grid > .teacher-card:nth-child(4) { animation-delay: .17s; }
      .card-grid > .teacher-card:nth-child(n+5) { animation-delay: .22s; }
      .history-list > .history-card:nth-child(1) { animation-delay: .02s; }
      .history-list > .history-card:nth-child(2) { animation-delay: .08s; }
      .history-list > .history-card:nth-child(3) { animation-delay: .14s; }
      .history-list > .history-card:nth-child(n+4) { animation-delay: .2s; }
      .mini-list .mini-row { animation: fadeInUp .4s cubic-bezier(.22,1,.36,1) backwards; transition: background .2s ease, transform .2s ease; }
      .mini-list .mini-row:nth-child(1) { animation-delay: .04s; }
      .mini-list .mini-row:nth-child(2) { animation-delay: .1s; }
      .mini-list .mini-row:nth-child(3) { animation-delay: .16s; }
      .mini-list .mini-row:hover { transform: translateX(2px); background: var(--beige); }
      /* Styled by the entry's actual dense-ranked position (data-position,
         set from computeTop3's position field), never by DOM row index —
         two teachers tied for Position 1 must get identical styling even
         though only one of them is the first element in the list. */
      .mini-list-medals .mini-row[data-position="1"] { border-left: 3px solid var(--terracotta); position: relative; }
      .mini-list-medals .mini-row[data-position="1"]::after { content: "✦"; position: absolute; right: 10px; top: 50%; transform: translateY(-50%); color: var(--terracotta); font-size: 12px; opacity: .55; pointer-events: none; }
      .mini-list-medals .mini-row[data-position="2"] { border-left: 3px solid var(--sage-deep); }
      .mini-list-medals .mini-row[data-position="3"] { border-left: 3px solid var(--taupe); }

      .boot-screen { height: 100vh; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; background: var(--cream); color: var(--charcoal-soft); }
      .boot-mark { font-size: 32px; color: var(--terracotta); animation: pulse 1.4s ease-in-out infinite; }
      @keyframes pulse { 0%,100% { opacity: .4; transform: scale(1);} 50% { opacity: 1; transform: scale(1.15);} }

      /* ---------- login ---------- */
      .login-screen { min-height: 100vh; width: 100%; background: radial-gradient(circle at 15% 20%, var(--cream-deep), var(--cream) 60%); display: flex; align-items: center; justify-content: center; position: relative; overflow-x: hidden; overflow-y: auto; padding: 24px; }
      .login-decor { position: absolute; inset: 0; pointer-events: none; }
      .login-decor::before { content: ""; position: absolute; top: -80px; right: -80px; width: 320px; height: 320px; border-radius: 50%; background: radial-gradient(circle, rgba(186,215,151,0.35), transparent 70%); }
      .login-decor::after { content: ""; position: absolute; bottom: -100px; left: -100px; width: 340px; height: 340px; border-radius: 50%; background: radial-gradient(circle, rgba(103,6,38,0.08), transparent 70%); }
      .sparkle { position: absolute; color: var(--terracotta); opacity: .35; }
      .login-card { position: relative; margin-block: auto; background: #FFFBF3; border: 1px solid var(--beige-deep); border-radius: 28px; padding: 40px 36px; width: 100%; max-width: 400px; box-shadow: 0 24px 60px -20px rgba(58,46,48,0.22); }
      .login-brand { display: flex; flex-direction: column; align-items: center; gap: 8px; margin-bottom: 28px; }
      .school-logo-login { display: block; width: min(100%, 248px); height: auto; border: 1px solid rgba(80, 60, 50, 0.08); border-radius: 12px; box-shadow: 0 3px 12px rgba(58,46,48,0.08); }
      .login-brand-text-wrap { display: flex; flex-direction: column; align-items: center; }
      .login-title { display: flex; flex-direction: column; align-items: center; line-height: 1; }
      .login-title .brand-pathway { font-size: 44px; }
      .login-title .brand-excellence { font-size: 40px; margin-top: -6px; margin-left: 0; }
      .brand-excellence-wrap { position: relative; display: inline-block; }
      .login-brand-star { position: absolute; left: -16px; top: -1px; font-size: 13px; color: var(--terracotta); opacity: .8; pointer-events: none; }
      .login-tagline { font-size: 13px; color: var(--charcoal-soft); margin-top: 10px; text-align: center; }
      .role-tabs { display: flex; background: var(--beige); border-radius: 14px; padding: 4px; margin-bottom: 22px; }
      .role-tabs-inline { max-width: 460px; margin-bottom: 20px; }
      .role-tab { flex: 1; border: none; background: none; padding: 9px 8px; border-radius: 10px; font-size: 13px; font-weight: 600; color: var(--charcoal-soft); cursor: pointer; transition: all .25s ease; }
      .role-tab.active { background: var(--terracotta); color: var(--cream); box-shadow: 0 6px 16px -6px rgba(103,6,38,0.55); }
      .login-form { display: flex; flex-direction: column; gap: 14px; }
      .login-form label, .form-grid label { display: flex; flex-direction: column; gap: 6px; font-size: 12.5px; font-weight: 600; color: var(--charcoal-soft); }
      .login-form input, .form-grid input, .form-grid select, select, .search-input, .num-input, .remark-input, .remark-cell, .date-input, textarea { font-family: 'Inter', sans-serif; border: 1px solid var(--beige-deep); background: var(--cream); border-radius: 12px; padding: 10px 12px; font-size: 14px; color: var(--charcoal); outline: none; transition: border-color .2s ease, box-shadow .2s ease; }
      .login-form input:focus, .form-grid input:focus, select:focus, textarea:focus, .num-input:focus, .date-input:focus { border-color: var(--terracotta); box-shadow: 0 0 0 3px rgba(103,6,38,0.14); }
      .form-error { background: rgba(140,31,68,0.1); color: var(--rose-deep); border-radius: 10px; padding: 8px 12px; font-size: 12.5px; }
      .profile-rows { margin: 0; display: grid; gap: 10px; }
      .profile-row { display: flex; justify-content: space-between; gap: 16px; padding-bottom: 10px; border-bottom: 1px solid var(--beige-deep); }
      .profile-row:last-child { border-bottom: none; padding-bottom: 0; }
      .profile-row dt { font-size: 12.5px; color: var(--charcoal-soft); font-weight: 500; }
      .profile-row dd { margin: 0; font-size: 14px; color: var(--charcoal); font-weight: 500; text-align: right; overflow-wrap: anywhere; }
      .profile-photo-control { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; margin-bottom: 16px; }
      .profile-photo-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
      .profile-photo-actions input[type="file"] { display: none; }
      .profile-photo-control > .form-error { flex-basis: 100%; }
      .fp-forgot-row { display: flex; justify-content: flex-end; margin-top: -6px; }
      .fp-link { background: none; border: none; padding: 4px 2px; font-family: 'Inter', sans-serif; font-size: 12.5px; font-weight: 500; color: var(--terracotta); cursor: pointer; text-decoration: underline; text-underline-offset: 3px; }
      .fp-link:hover:not(:disabled) { color: var(--terracotta-deep); }
      .fp-link:disabled { color: var(--charcoal-soft); cursor: default; text-decoration: none; }
      .fp-link-center { align-self: center; }
      .fp-row { display: flex; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
      .fp-heading { margin: 0 0 4px; font-size: 20px; font-weight: 600; color: var(--charcoal); }
      .fp-text { margin: 0 0 6px; font-size: 13.5px; line-height: 1.5; color: var(--charcoal-soft); }
      .fp-otp-input { width: 100%; text-align: center; font-family: 'Space Grotesk', sans-serif; font-size: 24px; font-weight: 600; letter-spacing: .5em; padding-left: calc(12px + .5em); }
      .fp-reqs { list-style: none; margin: 0; padding: 0; display: grid; gap: 4px; font-size: 12.5px; color: var(--charcoal-soft); }
      .fp-reqs li.met { color: var(--sage-deep); font-weight: 500; }
      .fp-info { background: var(--beige); border: 1px solid var(--beige-deep); border-radius: 12px; padding: 10px 12px; font-size: 13px; color: var(--charcoal); line-height: 1.5; }
      .password-field { position: relative; display: flex; }
      .password-field input { width: 100%; padding-right: 38px; }
      .password-toggle { position: absolute; right: 6px; top: 50%; transform: translateY(-50%); border: none; background: none; color: var(--charcoal-soft); cursor: pointer; padding: 6px; border-radius: 8px; display: flex; align-items: center; justify-content: center; transition: color .2s ease, background .2s ease; }
      .password-toggle:hover { color: var(--terracotta); background: var(--sage); opacity: .9; }
      .form-success { background: rgba(186,215,151,0.3); color: var(--sage-deep); border-radius: 10px; padding: 8px 12px; font-size: 12.5px; }
      .btn { font-family: 'Inter', sans-serif; border: none; border-radius: 12px; padding: 11px 18px; font-size: 13.5px; font-weight: 600; cursor: pointer; transition: transform .2s cubic-bezier(.22,1,.36,1), box-shadow .25s ease, background .2s ease; }
      .btn:hover { transform: translateY(-1px); }
      .btn:active { transform: scale(.97) translateY(0); }
      .btn-primary { background: var(--terracotta); color: var(--cream); box-shadow: 0 8px 18px -8px rgba(103,6,38,0.55); }
      .btn-primary:hover { background: var(--terracotta-deep); box-shadow: 0 12px 22px -8px rgba(103,6,38,0.5); }
      .btn-ghost { background: var(--beige); color: var(--charcoal); }
      .btn-ghost:hover { background: var(--sage); color: var(--charcoal); box-shadow: 0 8px 16px -10px rgba(79,122,56,0.22); }
      .btn-block { width: 100%; }
      .link-btn { background: none; border: none; color: var(--terracotta); font-size: 12.5px; font-weight: 600; cursor: pointer; margin-top: 16px; align-self: center; display: block; width: 100%; text-align: center; }
      .login-foot { margin-top: 18px; font-size: 11px; color: var(--charcoal-soft); text-align: center; opacity: .8; }

      /* ---------- shell ---------- */
      .app-shell { display: flex; min-height: 100vh; background: var(--cream); overflow-x: hidden; }
      .sidebar { position: relative; overflow: hidden; width: 252px; height: 100vh; box-sizing: border-box; min-height: 0; background: #FFFBF3; border-right: 1px solid var(--beige-deep); display: flex; flex-direction: column; padding: 22px 16px; flex-shrink: 0; }
      .sidebar::before { content: ""; position: absolute; top: -18px; right: -30px; width: 190px; height: 260px; background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 190 260' fill='none'%3E%3Cpath d='M170 4C150 30 150 60 130 82C108 106 84 116 78 146C72 176 90 196 78 224C68 248 46 254 30 256' stroke='%234F7A38' stroke-width='2' stroke-linecap='round'/%3E%3Cpath d='M112 96C112 96 96 88 100 68C118 72 124 88 112 96Z' fill='%23BAD797' fill-opacity='0.55'/%3E%3Cpath d='M92 150C92 150 76 144 78 124C96 128 104 142 92 150Z' fill='%23BAD797' fill-opacity='0.5'/%3E%3Cpath d='M70 208C70 208 54 202 56 182C74 186 82 200 70 208Z' fill='%23BAD797' fill-opacity='0.45'/%3E%3C/svg%3E"); background-repeat: no-repeat; background-size: contain; opacity: .38; pointer-events: none; z-index: 0; }
      .sidebar > * { position: relative; z-index: 1; }
      .sidebar-brand { display: flex; align-items: center; gap: 10px; padding: 2px 8px 24px; color: var(--charcoal); }
      .sidebar-mark { color: var(--rose-deep); font-size: 18px; width: 30px; height: 30px; flex-shrink: 0; display: inline-flex; align-items: center; justify-content: center; }
      .sidebar-school-mark { width: 36px; height: 48px; overflow: hidden; border: 1px solid rgba(80, 60, 50, 0.1); border-radius: 10px; background: #fff; }
      .sidebar-school-mark img { display: block; height: 48px; width: auto; max-width: none; }
      .brand-flourish { width: 100%; height: 100%; opacity: .8; transform: rotate(-18deg); }
      .sidebar-brand-text { display: flex; flex-direction: column; line-height: 1; }
      .brand-pathway { font-family: 'Fraunces', serif; font-weight: 700; font-size: 21px; letter-spacing: .2px; color: var(--terracotta); }
      .brand-excellence { font-family: 'Dancing Script', cursive; font-weight: 700; font-size: 20px; color: var(--sage-deep); margin-top: -2px; margin-left: 26px; }
      .sidebar nav { display: flex; flex-direction: column; gap: 2px; flex: 1; min-height: 0; overflow-y: auto; overflow-x: hidden; }
      .nav-item { display: flex; align-items: center; gap: 12px; border: none; background: none; text-align: left; padding: 10px 12px; border-radius: 12px; font-size: 13.5px; font-weight: 500; color: var(--charcoal-soft); cursor: pointer; transition: background .25s ease, transform .2s ease, color .2s ease; }
      .nav-item:hover { background: var(--sage); color: var(--charcoal); transform: translateX(2px); }
      .nav-item:hover .nav-icon { transform: translateX(1px) scale(1.08); }
      .nav-item.active { background: var(--terracotta); color: var(--cream); font-weight: 600; }
      .nav-icon { width: 18px; text-align: center; opacity: .85; display: inline-block; transition: transform .25s cubic-bezier(.22,1,.36,1); }
      .sidebar-foot { position: relative; flex-shrink: 0; border-top: 1px solid var(--beige-deep); padding-top: 14px; margin-top: 10px; }
      .sidebar-foot-leaf { position: absolute; left: -6px; bottom: 54px; width: 46px; height: 46px; color: var(--sage-deep); opacity: .3; transform: rotate(96deg) scaleX(-1); pointer-events: none; }
      .sidebar-user { display: flex; align-items: center; gap: 10px; margin-bottom: 12px; padding: 0 4px; }
      .avatar { width: 36px; height: 36px; border-radius: 50%; background: var(--lavender); color: var(--cream); display: flex; align-items: center; justify-content: center; font-weight: 700; font-size: 13px; flex-shrink: 0; overflow: hidden; }
      .avatar img { width: 100%; height: 100%; object-fit: cover; }
      .avatar-sm { width: 28px; height: 28px; font-size: 10px; }
      .teacher-identity { display: inline-flex; align-items: center; gap: 8px; vertical-align: middle; }
      .teacher-identities-inline { display: flex; flex-wrap: wrap; gap: 10px; margin: 0 0 14px; }
      .avatar-lg { width: 46px; height: 46px; font-size: 15px; }
      .sidebar-user-name { font-size: 13px; font-weight: 600; }
      .sidebar-user-role { font-size: 11px; color: var(--charcoal-soft); }
      .sidebar-backdrop { display: none; }
      /* Desktop: the shell is exactly one viewport tall and the page scrolls
         INSIDE .main-area. Previously the shell grew with the page, so the
         100vh sidebar scrolled away with it and stopped short of the bottom.
         Now the sidebar always spans top to bottom: brand on top, nav scrolling
         in the middle (flex:1; min-height:0), account + Sign Out pinned below. */
      @media (min-width: 801px) {
        .app-shell { height: 100vh; height: 100dvh; min-height: 0; overflow: hidden; }
        .sidebar { height: 100%; }
        .main-area { height: 100%; overflow-y: auto; overflow-x: hidden; }
      }

      .main-area { flex: 1; min-width: 0; }
      .topbar { display: flex; align-items: center; gap: 14px; padding: 22px 34px 6px; transition: padding-top .2s ease; }
      .topbar-lowered { padding-top: 42px; }
      .topbar h1 { font-size: 24px; margin: 0; font-weight: 600; color: var(--charcoal); }
      .topbar p { margin: 2px 0 0; color: var(--charcoal-soft); font-size: 13px; }
      .menu-btn { display: none; background: none; border: none; font-size: 20px; cursor: pointer; color: var(--charcoal); }
      .content { padding: 18px 34px 60px; }
      .page { display: flex; flex-direction: column; gap: 22px; }
      .page-head { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 12px; }
      .page-head h2 { margin: 0; font-size: 20px; font-weight: 600; }
      .page-head-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
      .page-note { font-size: 12.5px; color: var(--charcoal-soft); margin: -12px 0 0; }
      .section-title { margin: 4px 0 -8px; font-size: 16px; font-weight: 600; }

      /* ---------- hero ---------- */
      .hero-card { position: relative; overflow: hidden; background: linear-gradient(120deg, #EEF5E4 0%, #DCEBC5 100%); border: 1px solid rgba(79,122,56,0.16); border-radius: 24px; padding: 26px 30px; display: flex; align-items: center; justify-content: space-between; gap: 18px; flex-wrap: wrap; animation: fadeInUp .5s cubic-bezier(.22,1,.36,1); }
      .hero-card::before { content: ""; position: absolute; top: -60px; right: -40px; width: 220px; height: 220px; border-radius: 50%; background: radial-gradient(circle, rgba(103,6,38,0.07), transparent 70%); pointer-events: none; }
      .hero-card::after { content: ""; position: absolute; bottom: -20px; right: -14px; width: 130px; height: 130px; background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 60 60' fill='none'%3E%3Cpath d='M6 54C6 54 10 36 24 26C34 19 46 16 54 6' stroke='%234F7A38' stroke-width='1.6' stroke-linecap='round'/%3E%3Cpath d='M20 34C20 34 13 30 15 21C24 23 27 30 20 34Z' fill='%23670626' fill-opacity='0.14'/%3E%3Cpath d='M33 23C33 23 26 19 28 10C37 12 39 19 33 23Z' fill='%234F7A38' fill-opacity='0.28'/%3E%3Cpath d='M45 13C45 13 39 10 41 3C48 5 50 11 45 13Z' fill='%234F7A38' fill-opacity='0.28'/%3E%3C/svg%3E"); background-repeat: no-repeat; background-size: contain; opacity: .5; transform: rotate(8deg); pointer-events: none; }
      .hero-eyebrow { font-size: 13px; color: var(--terracotta); font-weight: 600; margin-bottom: 6px; position: relative; }
      .hero-card h2 { margin: 0; font-size: 21px; font-weight: 500; position: relative; color: var(--charcoal); }
      .hero-badge { position: relative; background: var(--cream); border: 1px solid var(--terracotta); border-radius: 100px; padding: 8px 16px; font-size: 12.5px; font-weight: 600; color: var(--terracotta-deep); }
      .hero-card-decor { position: relative; overflow: hidden; }
      .hero-sparkle { position: absolute; color: var(--terracotta); opacity: .18; pointer-events: none; }
      .hero-sparkle-1 { top: 14px; right: 14%; font-size: 20px; }
      .hero-sparkle-2 { bottom: 16px; right: 6%; font-size: 13px; opacity: .16; color: var(--sage-deep); }
      .hero-sparkle-3 { top: 50%; right: 26%; font-size: 10px; opacity: .14; }

      /* ---------- stat cards ---------- */
      .stat-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px,1fr)); gap: 16px; }
      .stat-card { position: relative; background: #FFFBF3; border: 1px solid var(--beige-deep); border-radius: 18px; padding: 18px 20px; overflow: hidden; transition: transform .25s cubic-bezier(.22,1,.36,1), box-shadow .25s ease, border-color .25s ease; }
      .stat-card::after { content: ""; position: absolute; top: -18px; right: -18px; width: 60px; height: 60px; border-radius: 50%; background: radial-gradient(circle, rgba(186,215,151,0.4), transparent 72%); pointer-events: none; }
      .stat-card:hover { transform: translateY(-3px); box-shadow: 0 14px 26px -16px rgba(58,46,48,0.28); border-color: var(--sage-deep); }
      .stat-card:hover .stat-value { transform: scale(1.03); }
      .stat-card:hover .stat-icon { transform: translateY(-1px) scale(1.08); }
      .stat-icon { font-size: 16px; color: var(--terracotta); margin-bottom: 8px; display: inline-block; transition: transform .25s cubic-bezier(.22,1,.36,1); position: relative; }
      .stat-value { font-size: 26px; font-weight: 700; display: inline-block; transition: transform .25s cubic-bezier(.22,1,.36,1); color: var(--terracotta); position: relative; }
      .stat-label { font-size: 12px; color: var(--charcoal-soft); margin-top: 2px; position: relative; }
      .stat-card-clickable { cursor: pointer; text-align: left; width: 100%; font-family: inherit; }
      .missing-eval-pills { display: flex; flex-wrap: wrap; gap: 6px; }
      .missing-eval-pill { border: 1.5px solid var(--sage-deep); background: rgba(186,215,151,0.18); color: var(--sage-deep); border-radius: 100px; padding: 5px 12px; font-size: 11.5px; font-weight: 600; cursor: pointer; transition: all .2s ease; }
      .missing-eval-pill:hover { background: var(--sage-deep); color: var(--cream); transform: translateY(-1px); }
      .missing-eval-pill-static { cursor: default; }
      .missing-eval-pill-static:hover { background: rgba(186,215,151,0.18); color: var(--sage-deep); transform: none; }

      /* ---------- cards / grid ---------- */
      .two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 18px; }
      .reward-leaderboard-row { display: flex; align-items: stretch; gap: 18px; flex-wrap: wrap; }
      .reward-leaderboard-row > .reward-col { flex: 1.3 1 300px; min-width: 280px; }
      .reward-leaderboard-row > .leaderboard-col { flex: 1 1 240px; min-width: 240px; }
      .reward-leaderboard-row > .reward-col > .reward-coupon,
      .reward-leaderboard-row > .reward-col > .card,
      .reward-leaderboard-row > .leaderboard-col > .card { height: 100%; }
      .card { background: #FFFBF3; border: 1px solid var(--beige-deep); border-radius: 20px; padding: 20px 22px; transition: transform .25s cubic-bezier(.22,1,.36,1), box-shadow .25s ease, border-color .25s ease; animation: fadeInUp .5s cubic-bezier(.22,1,.36,1) backwards; }
      .card:hover { transform: translateY(-2px); box-shadow: 0 16px 30px -20px rgba(58,46,48,0.26); border-color: var(--sage-deep); }
      .two-col > .card:nth-child(1) { animation-delay: .03s; }
      .two-col > .card:nth-child(2) { animation-delay: .09s; }
      .card h3 { margin: 0 0 14px; font-size: 15px; font-weight: 600; font-family: 'Fraunces', serif; color: var(--charcoal); }
      .factor-chart-wrap { width: 75%; min-width: 260px; height: 220px; }
      .card-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(230px,1fr)); gap: 16px; }

      .mini-list { display: flex; flex-direction: column; gap: 8px; }
      .mini-row { display: flex; align-items: center; gap: 10px; padding: 8px 10px; border-radius: 12px; background: var(--cream); }
      .mini-row-self { outline: 2px solid var(--terracotta); }
      .mini-rank { font-size: 15px; }
      .mini-name { flex: 1; font-size: 13.5px; font-weight: 500; }
      .mini-score { font-weight: 700; color: var(--terracotta); font-family: 'Space Grotesk', sans-serif; }
      .mini-stat-value { font-size: 30px; font-weight: 700; color: var(--terracotta); }
      .mini-stat-label { font-size: 12px; color: var(--charcoal-soft); margin-top: 2px; }

      /* ---------- teacher card ---------- */
      .teacher-card { position: relative; text-align: left; background: #FFFBF3; border: 1px solid var(--beige-deep); border-radius: 20px; padding: 18px; cursor: pointer; overflow: hidden; transition: transform .25s cubic-bezier(.22,1,.36,1), box-shadow .25s ease, border-color .25s ease; display: flex; flex-direction: column; gap: 14px; }
      .teacher-card::after { content: "✦"; position: absolute; top: 12px; right: 14px; font-size: 12px; color: var(--sage-deep); opacity: .5; pointer-events: none; }
      .teacher-card:hover { transform: translateY(-4px); box-shadow: 0 18px 30px -18px rgba(58,46,48,0.32); border-color: var(--terracotta); }
      .teacher-card:hover .score-ring { transform: scale(1.04); }
      .teacher-card-top { display: flex; align-items: center; gap: 12px; }
      .teacher-card-name { font-weight: 600; font-size: 14.5px; color: var(--terracotta); }
      .teacher-card-sub { font-size: 12px; color: var(--charcoal-soft); }
      .teacher-card-bottom { display: flex; align-items: center; gap: 14px; }
      .teacher-card-score { font-size: 20px; font-weight: 700; margin-top: 4px; color: var(--terracotta); font-family: 'Space Grotesk', sans-serif; }
      .teacher-card-score span { font-size: 12px; color: var(--charcoal-soft); font-weight: 500; }

      /* ---------- badges ---------- */
      .badge { display: inline-block; padding: 4px 11px; border-radius: 100px; font-size: 11px; font-weight: 700; letter-spacing: .2px; }
      .badge-sage { background: rgba(79,122,56,0.15); color: var(--sage-deep); }
      .badge-lavender { background: rgba(122,46,69,0.14); color: var(--lavender-deep); }
      .badge-terracotta { background: rgba(103,6,38,0.12); color: var(--terracotta); }
      .badge-rose { background: rgba(140,31,68,0.12); color: var(--rose-deep); }

      /* ---------- score ring ---------- */
      .score-ring { position: relative; flex-shrink: 0; transition: transform .3s cubic-bezier(.22,1,.36,1); }
      .score-ring svg { display: block; }
      .score-ring-label { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; }
      .score-ring-value { font-size: 24px; font-weight: 700; color: var(--terracotta); }
      .score-ring-sub { font-size: 10.5px; color: var(--charcoal-soft); text-align: center; padding: 0 6px; }
      .score-ring-sub2 { font-size: 9.5px; color: var(--terracotta); font-weight: 700; margin-top: 1px; }
      .score-ring-sparkle { position: absolute; top: -4px; right: -2px; font-size: 15px; color: var(--terracotta); opacity: 0; animation: sparklePop .7s cubic-bezier(.22,1,.36,1) 1.1s forwards; pointer-events: none; }

      /* ---------- tables ---------- */
      .table-card { background: #FFFBF3; border: 1px solid var(--beige-deep); border-radius: 20px; overflow: auto; }
      table { width: 100%; border-collapse: collapse; font-size: 13px; min-width: 560px; }
      thead th { text-align: center; padding: 13px 16px; font-weight: 600; color: var(--sage-deep); font-size: 11.5px; text-transform: uppercase; letter-spacing: .4px; border-bottom: 1px solid var(--beige-deep); background: rgba(186,215,151,0.16); }
      /* Sticky column headings — only on the bulk teacher tables that have
         a "Find teacher" search jumping to a row further down (Assessment,
         Syllabus), so a Coordinator never loses sight of which criterion/
         column they're grading after jumping to a row. Per the CSS Overflow
         spec, pairing overflow-x: auto with overflow-y: visible does not
         actually leave the y-axis free — the non-"visible" axis forces the
         other to compute as "auto" too, so the card still becomes a scroll
         container with no scrollport actually overflowing, and a sticky
         header inside a non-scrolling container never moves with page
         scroll (it just sits wherever it first laid out). Fix: give this
         card a bounded max-height and a deliberate, explicit overflow-y:
         auto, so it becomes a real internal scrollport that the card
         itself scrolls within — the standard sticky-header-plus-scrollable-
         table pattern. overflow-x stays auto so horizontal scrolling on
         narrow screens keeps working, and since thead/tbody share one
         table, they scroll together horizontally in lockstep. The header
         keeps its solid background so scrolling rows never show through
         it, and sits above them via z-index. */
      .table-card-sticky { max-height: 70vh; overflow-x: auto; overflow-y: auto; }
      .table-card-sticky thead th { position: sticky; top: 0; z-index: 2; background: #F4F5E4; }
      tbody td { padding: 11px 16px; border-bottom: 1px solid var(--beige); }
      tbody tr:last-child td { border-bottom: none; }
      tbody tr:hover { background: var(--cream); }
      /* row-actions is now only ever applied to an inner <div> wrapper
         inside a <td> (Coordinator/Teacher Management tables), never to the
         <td> itself — a table cell needs to keep its normal
         display: table-cell so table layout/borders aren't disrupted; the
         flex row lives one level in. */
      .row-actions { display: flex; gap: 10px; align-items: center; }
      .link-btn-danger { color: var(--rose-deep); }
      /* Dedicated class for Edit/Deactivate/Delete-style row-action
         buttons, separate from .link-btn so they no longer inherit that
         class's old standalone-link styling (full width, centered text,
         a fixed top margin) — those made sense for a lone link under a
         form, not a compact inline control sitting in a table row. */
      .row-action-btn { background: none; border: none; color: var(--terracotta); font-size: 12.5px; font-weight: 600; cursor: pointer; }
      .row-action-btn-danger { color: var(--rose-deep); }

      /* ---------- forms ---------- */
      .form-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; margin-bottom: 6px; }
      .chip-editor { margin-top: 16px; }
      .chip-editor-label { font-size: 12px; font-weight: 600; color: var(--charcoal-soft); margin-bottom: 8px; }
      .hint { font-weight: 400; color: var(--charcoal-soft); font-size: 11px; }
      .chip-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; background: var(--cream); border: 1px solid var(--beige-deep); border-radius: 12px; padding: 8px 10px; }
      .chip { background: var(--beige); border-radius: 100px; padding: 5px 10px; font-size: 12px; display: flex; align-items: center; gap: 6px; }
      .chip button { border: none; background: none; cursor: pointer; color: var(--charcoal-soft); font-size: 11px; }
      .chip-row input { border: none; background: none; flex: 1; min-width: 120px; padding: 4px; font-size: 12.5px; color: var(--charcoal); }
      .chip-row input:focus { outline: none; box-shadow: none; }
      .chip-label { cursor: pointer; }
      .chip-add-btn { padding: 4px 12px; font-size: 12px; white-space: nowrap; }
      .chip-rename-input { border: none; background: #fff; color: var(--charcoal); border-radius: 6px; padding: 2px 6px; font-size: 12px; width: 90px; }
      .chip-rename-input:focus { outline: 1px solid var(--sage-deep); box-shadow: none; }
      .assignment-list { display: flex; flex-direction: column; gap: 8px; margin-top: 8px; }
      .assignment-row { display: flex; align-items: center; gap: 10px; background: var(--cream); border-radius: 10px; padding: 8px 10px; }
      .assignment-row span { flex: 1; font-size: 13px; }
      .assignment-row input { flex: 1; }
      .assignment-add { display: flex; gap: 8px; margin-top: 10px; flex-wrap: wrap; }
      .assignment-add select, .assignment-add input { flex: 1; font-family: 'Inter', sans-serif; border: 1px solid var(--beige-deep); background: var(--cream); border-radius: 12px; padding: 10px 12px; font-size: 14px; color: var(--charcoal); outline: none; }
      .assignment-add select:focus, .assignment-add input:focus { border-color: var(--terracotta); box-shadow: 0 0 0 3px rgba(103,6,38,0.14); }
      .class-type-checkboxes { display: flex; flex-wrap: wrap; gap: 14px; margin-top: 6px; }
      .class-type-checkbox { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; font-weight: 600; color: var(--charcoal); cursor: pointer; }
      .class-type-checkbox input { width: 15px; height: 15px; accent-color: var(--terracotta); cursor: pointer; }
      .search-input { min-width: 180px; }
      .log-activity-form { display: flex; flex-direction: column; gap: 14px; }
      .log-activity-form label { display: flex; flex-direction: row; align-items: center; gap: 12px; }
      .log-activity-label { flex: 0 0 76px; font-size: 12.5px; font-weight: 600; color: var(--charcoal-soft); }
      .log-activity-form label > select, .log-activity-form label > input { flex: 1; min-width: 0; }

      /* ---------- modal ---------- */
      .modal-backdrop { position: fixed; inset: 0; background: rgba(58,46,48,0.4); display: flex; align-items: center; justify-content: center; z-index: 100; padding: 20px; backdrop-filter: blur(2px); animation: fadeIn .2s ease; }
      @keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } }
      .modal { background: #FFFBF3; border-radius: 24px; padding: 26px 28px; width: 100%; max-width: 460px; max-height: 88vh; overflow-y: auto; overflow-x: hidden; box-shadow: 0 30px 70px -20px rgba(58,46,48,0.4); animation: slideUp .25s cubic-bezier(.22,1,.36,1); }
      .modal-wide { max-width: 720px; }
      @keyframes slideUp { from { opacity: 0; transform: translateY(14px); } to { opacity: 1; transform: translateY(0); } }
      .modal-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 18px; }
      .modal-head h3 { margin: 0; font-size: 17px; font-weight: 600; font-family: 'Fraunces', serif; color: var(--charcoal); }
      .modal-actions { display: flex; justify-content: flex-end; gap: 10px; margin-top: 18px; }
      .icon-btn { border: none; background: var(--sage); width: 28px; height: 28px; border-radius: 50%; cursor: pointer; font-size: 12px; color: var(--charcoal); display: inline-flex; align-items: center; justify-content: center; transition: background .2s ease; }
      .icon-btn:hover { background: var(--sage-deep); color: var(--cream); }

      /* ---------- toast ---------- */
      .saved-toast { position: fixed; bottom: 26px; right: 26px; background: var(--terracotta); color: var(--cream); padding: 11px 20px; border-radius: 100px; font-size: 13px; font-weight: 600; box-shadow: 0 14px 30px -10px rgba(58,46,48,0.4); animation: slideIn .35s cubic-bezier(.22,1,.36,1); z-index: 200; display: flex; align-items: center; gap: 6px; }
      .save-error-toast { background: var(--rose-deep); gap: 12px; z-index: 210; max-width: min(92vw, 520px); border-radius: 18px; }
      .save-error-retry, .save-error-dismiss { background: rgba(255,255,255,0.22); color: var(--cream); border: none; border-radius: 100px; padding: 5px 12px; font-size: 12px; font-weight: 600; cursor: pointer; }
      .save-error-dismiss { padding: 5px 9px; }
      .saved-toast-check { display: inline-block; animation: gentlePop .4s cubic-bezier(.22,1,.36,1) .1s backwards; }
      @keyframes slideIn { from { opacity: 0; transform: translateX(20px) scale(.96); } to { opacity: 1; transform: translateX(0) scale(1); } }

      /* ---------- calendar ---------- */
      .legend { display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 16px; }
      .legend-item { font-size: 11px; background: var(--cream); border-radius: 100px; padding: 5px 10px; color: var(--charcoal-soft); }
      /* The grid is its own bounded vertical scroll area so the weekday row can
         stick to the top of the calendar (not the page). minmax(0,1fr) keeps all
         seven columns equal on narrow screens. */
      .calendar-grid { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 8px; max-height: 70vh; overflow-y: auto; overflow-x: hidden; padding: 0 2px 4px; }
      .cal-weekday { position: sticky; top: 0; z-index: 3; background: #FFFBF3; color: var(--charcoal-soft); font-size: 10.5px; font-weight: 600; letter-spacing: .08em; text-align: center; padding: 6px 0; border-bottom: 1px solid var(--beige-deep); }
      .cal-pad { aspect-ratio: 1; visibility: hidden; }
      .calendar-grid .cal-tile { min-width: 0; }
      .cal-tile { aspect-ratio: 1; border: 1.5px solid var(--beige-deep); background: var(--cream); border-radius: 12px; display: flex; flex-direction: column; align-items: center; justify-content: center; cursor: pointer; transition: transform .2s cubic-bezier(.22,1,.36,1), box-shadow .2s ease, border-color .2s ease; gap: 2px; }
      .cal-tile-locked { opacity: .35; cursor: not-allowed; }
      /* School Holiday tiles stay visually distinct from both a locked day
         and any attendance-status color — a muted lavender rather than the
         rose/sage/terracotta palette used for actual attendance codes, so a
         holiday is never mistaken for Absent or any other status. */
      .cal-tile-holiday { background: rgba(122,46,69,0.1) !important; border-color: var(--lavender-deep) !important; }
      .cal-tile-holiday.cal-tile-locked { opacity: .7; }
      .cal-tile:hover { transform: scale(1.08); box-shadow: 0 10px 18px -10px rgba(58,46,48,0.26); border-color: var(--terracotta); z-index: 1; }
      .cal-tile-locked:hover { transform: none; box-shadow: none; border-color: var(--beige-deep); }
      .cal-day { font-size: 12.5px; font-weight: 600; color: var(--charcoal-soft); }
      .cal-emoji { font-size: 17px; }
      .status-picker { display: flex; flex-direction: column; gap: 8px; }
      .status-option { display: flex; align-items: center; gap: 10px; background: var(--cream); border: 1px solid var(--beige-deep); border-radius: 12px; padding: 10px 14px; cursor: pointer; font-size: 13px; text-align: left; transition: background .2s ease; }
      .status-option:hover { background: var(--sage); }
      .status-pts { margin-left: auto; font-weight: 700; color: var(--terracotta); }
      .status-clear { color: var(--charcoal-soft); font-style: italic; }

      /* ---------- picker ---------- */
      .picker-bar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
      .picker-bar select { min-width: 200px; }
      /* ---------- searchable teacher select ---------- */
      .searchable-select { position: relative; min-width: 200px; }
      .searchable-select-trigger { width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 8px; font-family: 'Inter', sans-serif; border: 1px solid var(--beige-deep); background: var(--cream); border-radius: 12px; padding: 10px 12px; font-size: 14px; color: var(--charcoal); cursor: pointer; text-align: left; }
      .searchable-select-selected { display: flex; align-items: center; gap: 8px; min-width: 0; }
      .searchable-select-trigger:hover { border-color: var(--terracotta); }
      .searchable-select-caret { font-size: 11px; color: var(--charcoal-soft); }
      .searchable-select-menu { position: absolute; z-index: 30; top: calc(100% + 6px); left: 0; min-width: 240px; background: #FFFBF3; border: 1px solid var(--beige-deep); border-radius: 14px; box-shadow: 0 20px 44px -16px rgba(58,46,48,0.35); padding: 8px; }
      .searchable-select-search { width: 100%; box-sizing: border-box; font-family: 'Inter', sans-serif; border: 1px solid var(--beige-deep); background: var(--cream); border-radius: 10px; padding: 8px 10px; font-size: 13px; color: var(--charcoal); outline: none; margin-bottom: 6px; }
      .searchable-select-search:focus { border-color: var(--terracotta); box-shadow: 0 0 0 3px rgba(103,6,38,0.14); }
      .searchable-select-options { max-height: 220px; overflow-y: auto; display: flex; flex-direction: column; gap: 2px; }
      .searchable-select-option { display: flex; align-items: center; gap: 8px; width: 100%; text-align: left; background: none; border: none; border-radius: 8px; padding: 7px 9px; font-size: 13px; color: var(--charcoal); cursor: pointer; }
      .searchable-select-option:hover { background: var(--sage); }
      .searchable-select-option.selected { background: var(--sage); font-weight: 600; }
      .searchable-select-empty { padding: 8px 9px; font-size: 12.5px; color: var(--charcoal-soft); }
      .month-nav { display: flex; align-items: center; gap: 6px; background: var(--cream); border: 1px solid var(--terracotta); border-radius: 100px; padding: 4px 6px; }
      .month-nav input[type=month] { border: none; background: none; font-size: 12.5px; font-weight: 600; padding: 4px 2px; color: var(--terracotta-deep); }
      .month-nav .icon-btn { font-size: 15px; background: none; color: var(--terracotta); }
      .month-nav .icon-btn:hover { background: var(--sage); color: var(--charcoal); }

      /* ---------- factor bars ---------- */
      .factor-bars { display: flex; flex-direction: column; gap: 12px; min-width: 220px; }
      .factor-bar-top { display: flex; justify-content: space-between; font-size: 12px; color: var(--charcoal-soft); margin-bottom: 5px; }
      .factor-bar-track { height: 8px; background: var(--beige); border-radius: 100px; overflow: hidden; }
      .factor-bar-fill { height: 100%; background: linear-gradient(90deg, var(--terracotta), var(--sage)); border-radius: 100px; transition: width 1s cubic-bezier(.22,1,.36,1); }
      .factor-bar-incomplete .factor-bar-top .hint { font-style: italic; color: var(--charcoal-soft); opacity: 0.75; }
      .factor-bar-track .factor-bar-fill-incomplete { background: repeating-linear-gradient(135deg, var(--beige), var(--beige) 6px, rgba(58,46,48,0.08) 6px, rgba(58,46,48,0.08) 12px); }

      /* ---------- profile ---------- */
      .profile-view { display: flex; flex-direction: column; gap: 20px; }
      .profile-head { display: flex; align-items: flex-start; justify-content: space-between; flex-wrap: wrap; gap: 12px; }
      .profile-name { display: flex; align-items: center; gap: 8px; font-family: 'Fraunces', serif; font-size: 21px; font-weight: 600; color: var(--charcoal); }
      .profile-sub { font-size: 13px; color: var(--charcoal-soft); margin: 4px 0 10px; }
      .profile-classes { display: flex; gap: 6px; flex-wrap: wrap; }
      .profile-score-row { display: flex; align-items: center; gap: 30px; flex-wrap: wrap; }
      .teacher-hero { display: flex; align-items: center; gap: 32px; background: #FFFBF3; border: 1px solid var(--beige-deep); border-radius: 22px; padding: 24px 28px; flex-wrap: wrap; }


      /* ---------- rating ---------- */
      .rating-slider { margin-bottom: 18px; }
      .rating-slider.compact { margin-bottom: 0; }
      .rating-slider-label { font-size: 13px; font-weight: 600; margin-bottom: 8px; }
      .rating-dots { display: flex; gap: 8px; }
      .rating-dot { width: 30px; height: 30px; border-radius: 50%; border: 1.5px solid var(--beige-deep); background: var(--cream); cursor: pointer; transition: all .15s ease; }
      .rating-dot.filled { background: var(--terracotta); border-color: var(--terracotta); }
      .rating-grid { display: flex; flex-direction: column; gap: 10px; }
      .rating-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; font-size: 13px; padding: 4px 0; }
      .rating-value { font-weight: 600; color: var(--terracotta); }
      .observation-card { display: flex; flex-direction: column; gap: 12px; }
      .observation-head { display: flex; justify-content: space-between; align-items: center; }
      .remark-box { background: var(--cream); border-radius: 10px; padding: 10px 12px; font-size: 12.5px; color: var(--charcoal-soft); font-style: italic; border-left: 2px solid var(--sage); }
      .remark-input { width: 100%; min-height: 60px; margin-top: 8px; resize: vertical; }
      .remark-cell { width: 100%; border: 1px solid transparent; background: none; }
      .remark-cell:hover, .remark-cell:focus { border-color: var(--beige-deep); background: var(--cream); }

      /* ---------- toggles ---------- */
      .check-toggle { border: 1.5px solid var(--beige-deep); background: var(--cream); border-radius: 10px; padding: 5px 10px; font-size: 12.5px; font-weight: 600; cursor: pointer; color: var(--rose-deep); transition: all .2s ease; }
      .check-toggle.on { background: rgba(79,122,56,0.16); border-color: var(--sage-deep); color: var(--sage-deep); }
      .num-input { width: 66px; text-align: center; }
      .row-error { color: var(--rose-deep); font-size: 10.5px; line-height: 1.3; margin-top: 4px; max-width: 140px; }
      .row-highlighted { background: rgba(186,215,151,0.4) !important; transition: background 1.5s ease; }
      .teacher-group-alt { background: rgba(58,46,48,0.035); }
      .teacher-group-alt:hover { background: rgba(58,46,48,0.06); }
      /* Marks the first row of a new teacher's group in grouped tables
         (multiple rows per teacher) with a subtle separator, using the same
         border color already used elsewhere on these tables — no new color,
         background or spacing introduced. Rows within the same teacher's
         group are visually unchanged. */
      .teacher-group-start td { border-top: 1px solid var(--beige-deep); }

      /* ---------- reward coupon ---------- */
      .reward-coupon { position: relative; background: linear-gradient(135deg, var(--terracotta) 0%, var(--terracotta-deep) 130%); border: 1.5px solid rgba(103,6,38,0.4); border-radius: 30px; padding: 8px; box-shadow: 0 30px 60px -26px rgba(58,46,48,0.5), 0 2px 0 rgba(248,243,232,0.12) inset; overflow: hidden; animation: rewardIn .6s cubic-bezier(.22,1,.36,1); }
      @keyframes rewardIn { from { opacity: 0; transform: translateY(10px) scale(.98); } to { opacity: 1; transform: translateY(0) scale(1); } }
      .reward-coupon::before, .reward-coupon::after { content: ""; position: absolute; top: 50%; width: 38px; height: 38px; background: var(--cream); border-radius: 50%; transform: translateY(-50%); box-shadow: inset 0 0 0 1.5px rgba(103,6,38,0.2); z-index: 2; }
      .reward-coupon::before { left: -19px; }
      .reward-coupon::after { right: -19px; }
      .reward-coupon-inner { position: relative; border: 1.5px dashed rgba(248,243,232,0.35); border-radius: 24px; padding: 40px 30px 32px; text-align: center; }
      .reward-coupon-inner::before { content: ""; position: absolute; top: -34px; right: -30px; width: 150px; height: 150px; border-radius: 50%; background: radial-gradient(circle, rgba(186,215,151,0.28), transparent 70%); pointer-events: none; }
      .reward-coupon-inner::after { content: ""; position: absolute; bottom: -40px; left: -26px; width: 130px; height: 130px; border-radius: 50%; background: radial-gradient(circle, rgba(186,215,151,0.18), transparent 70%); pointer-events: none; }
      .reward-coupon-eyebrow { font-family: 'Fraunces', serif; font-size: clamp(15px, 2.4vw, 20px); font-weight: 600; letter-spacing: 1.4px; text-transform: uppercase; color: var(--cream); position: relative; }
      .reward-coupon-eyebrow { display: inline-flex; align-items: center; gap: 8px; }
      .reward-coupon-trophy { display: inline-block; animation: gentlePop .6s cubic-bezier(.22,1,.36,1) .3s backwards; }
      .reward-coupon-dot { color: var(--sage); font-size: 14px; flex-shrink: 0; animation: sparklePop .6s cubic-bezier(.22,1,.36,1) .5s backwards; }
      .reward-coupon-divider { display: flex; align-items: center; gap: 14px; max-width: 360px; margin: 16px auto; position: relative; }
      .reward-coupon-line { flex: 1; height: 1px; background: linear-gradient(90deg, transparent, rgba(248,243,232,0.5), transparent); }
      .reward-coupon-name { font-family: 'Space Grotesk', sans-serif; font-weight: 700; font-size: clamp(26px, 5vw, 44px); line-height: 1.15; color: var(--cream); padding: 0 10px; position: relative; }
      .reward-coupon-foot { margin-top: 20px; font-size: 12px; letter-spacing: .3px; color: var(--sage); font-weight: 600; opacity: .95; position: relative; }
      .reward-coupon-leaf { position: absolute; bottom: 8px; right: 14px; width: 40px; height: 40px; color: var(--sage); opacity: .4; transform: rotate(20deg); pointer-events: none; }

      /* ---------- history ---------- */
      .history-list { display: flex; flex-direction: column; gap: 12px; }
      .history-card { background: #FFFBF3; border: 1px solid var(--beige-deep); border-radius: 18px; padding: 16px 20px; cursor: pointer; transition: transform .2s ease, box-shadow .2s ease, border-color .2s ease; }
      .history-card:hover { transform: translateY(-2px); box-shadow: 0 14px 26px -18px rgba(58,46,48,0.28); border-color: var(--sage-deep); }
      .history-card-top { display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px; }
      .history-month { font-weight: 600; font-family: 'Fraunces', serif; color: var(--charcoal); }
      .history-score { font-size: 22px; font-weight: 700; margin-bottom: 8px; color: var(--terracotta); }
      .history-score span { font-size: 12px; color: var(--charcoal-soft); font-weight: 500; }
      .history-factors { display: flex; gap: 14px; flex-wrap: wrap; font-size: 11.5px; color: var(--charcoal-soft); }

      .release-row { display: flex; align-items: center; justify-content: space-between; margin-top: 14px; }

      /* ---------- daily entry ---------- */
      .daily-entry-summary { font-size: 12.5px; color: var(--charcoal-soft); }
      .mark-all-row { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 14px; }
      .daily-entry-list { display: flex; flex-direction: column; gap: 10px; margin-top: 4px; }
      .daily-entry-row { display: flex; align-items: center; justify-content: space-between; gap: 14px; background: var(--cream); border: 1px solid var(--beige-deep); border-radius: 14px; padding: 12px 16px; flex-wrap: wrap; transition: border-color .2s ease; }
      .daily-entry-row:hover { border-color: var(--sage-deep); }
      .daily-entry-teacher { display: flex; flex-direction: column; gap: 2px; min-width: 150px; }
      .daily-entry-teacher-name { font-weight: 600; font-size: 13.5px; color: var(--charcoal); }
      .daily-entry-teacher-sub { font-size: 11.5px; color: var(--charcoal-soft); }
      .daily-entry-status-row { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
      .daily-status-btn { border: 1.5px solid var(--beige-deep); background: #FFFBF3; color: var(--charcoal); border-radius: 10px; padding: 6px 10px; font-size: 11.5px; font-weight: 500; cursor: pointer; display: inline-flex; align-items: center; gap: 5px; transition: all .2s ease; white-space: nowrap; }
      .daily-status-btn:hover { border-color: var(--sage-deep); transform: translateY(-1px); }
      .daily-status-btn.selected { background: var(--terracotta); border-color: var(--terracotta); color: var(--cream); font-weight: 700; box-shadow: 0 6px 14px -8px rgba(103,6,38,0.55); }
      .daily-status-select { display: none; width: 100%; padding: 10px 12px; font-size: 14px; border: 1.5px solid var(--beige-deep); border-radius: 10px; background: #FFFBF3; color: var(--charcoal); min-height: 44px; }
      @media (max-width: 640px) {
        .daily-entry-row { flex-direction: column; align-items: stretch; }
        .daily-entry-status-row { display: none; }
        .daily-status-select { display: block; }
      }
      .daily-status-btn.clear-btn { color: var(--charcoal-soft); font-style: italic; border-style: dashed; }
      .daily-entry-noentry { font-size: 10.5px; font-weight: 700; letter-spacing: .2px; color: var(--rose-deep); background: rgba(140,31,68,0.12); padding: 4px 10px; border-radius: 100px; margin-right: 4px; }

      /* ---------- empty state ---------- */
      .empty-state { text-align: center; padding: 30px 10px; color: var(--charcoal-soft); position: relative; animation: fadeIn2 .5s ease; }
      .empty-mark { font-size: 22px; color: var(--terracotta); margin-bottom: 8px; animation: gentlePop .5s cubic-bezier(.22,1,.36,1) .1s backwards; }
      .empty-title { font-weight: 600; font-size: 13.5px; color: var(--charcoal); }
      .empty-body { font-size: 12px; margin-top: 4px; max-width: 320px; margin-left: auto; margin-right: auto; }

      /* ---------- responsive ---------- */
      @media (max-width: 980px) {
        .two-col { grid-template-columns: 1fr; }
        .form-grid { grid-template-columns: 1fr; }
      }
      @media (max-width: 800px) {
        .sidebar { position: fixed; z-index: 150; height: 100vh; left: -270px; transition: left .25s ease; box-shadow: 20px 0 40px rgba(0,0,0,0.15); }
        .sidebar.open { left: 0; }
        .sidebar-backdrop { display: block; position: fixed; inset: 0; background: rgba(0,0,0,0.35); z-index: 140; }
        .menu-btn { display: block; }
        .content { padding: 14px 16px 50px; }
        .topbar { padding: 16px 16px 4px; }
        .topbar-lowered { padding-top: 30px; }
        table { min-width: 640px; }
        .teacher-hero { flex-direction: column; align-items: flex-start; }
        .factor-chart-wrap { width: 100%; }
        .calendar-grid { gap: 5px; }
        .picker-bar, .page-head-actions { row-gap: 8px; }
        .modal { padding: 22px 18px; }
      }
      @media (max-width: 480px) {
        .login-screen { padding: 16px; }
        .login-card { padding: 30px 22px; }
        .login-title .brand-pathway { font-size: 34px; }
        .login-title .brand-excellence { font-size: 30px; margin-top: -4px; }
        .login-brand-star { left: -12px; font-size: 11px; }
        .factor-chart-wrap { min-width: 0; }
        .content { padding: 12px 12px 44px; }
      }
    `}</style>
  );
}
