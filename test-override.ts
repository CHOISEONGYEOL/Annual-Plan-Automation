/**
 * 변동 시간표 + UPSERT 로직 통합 테스트
 *
 * 실행: npx tsx test-override.ts
 *
 * Supabase 연결 없이, storage 메서드를 가짜 in-memory 배열로 대체하여
 * applyWeeklyOverride / saveClassSessions 로직을 검증한다.
 */

// ============================================================
// 1. 타입 정의 (소스에서 필요한 것만 복사)
// ============================================================
type ExamSegment = 'before_first' | 'between_first_second' | 'after_second';

interface ClassSession {
  id?: string;
  sessionNumber: number | null;
  date: string;
  dayOfWeek: string;
  period: number;
  classInfo: string;
  academicEvent: string;
  content: string;
  isBeforeFirstTest: boolean;
  segment?: ExamSegment;
  schoolId?: string;
  year?: number;
  semester?: 1 | 2;
  teacherId?: string;
  teacherName?: string;
  grade?: number;
  classNumber?: number;
  subject?: string;
}

interface CalendarEvent {
  id: string;
  date: string;
  type: string;
  name: string;
  grades: number[];
}

interface SavedCalendar {
  id: string;
  schoolId: string;
  schoolName: string;
  year: number;
  semester: 1 | 2;
  events: CalendarEvent[];
  createdAt: string;
  updatedAt: string;
  savedAt: string;
}

interface OverrideEntry {
  grade: number;
  classNumber: number;
  subject: string;
  dayOfWeek: number;
  period: number;
}

// ============================================================
// 2. 유틸 함수 (소스 로직 그대로 복사)
// ============================================================
const formatDate = (date: Date): string =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

const getDayOfWeekName = (dayOfWeek: number): string =>
  ['일요일', '월요일', '화요일', '수요일', '목요일', '금요일', '토요일'][dayOfWeek];

const isEventForGrade = (event: CalendarEvent, grade: number): boolean => {
  if (!event.grades || event.grades.length === 0) return true;
  return event.grades.includes(grade);
};

const isNonClassDay = (
  date: Date,
  events: CalendarEvent[],
  grade: number,
): { isNonClass: boolean; eventName: string } => {
  const dateStr = formatDate(date);
  const dayEvents = events.filter((e) => e.date === dateStr && isEventForGrade(e, grade));
  for (const event of dayEvents) {
    if (['holiday', 'midterm', 'final', 'recess', 'substitute', 'mocktest', 'direct'].includes(event.type)) {
      return { isNonClass: true, eventName: event.name };
    }
  }
  return { isNonClass: false, eventName: '' };
};

const findFirstTestStartDate = (events: CalendarEvent[], grade: number): string | null => {
  const midterms = events.filter((e) => e.type === 'midterm' && isEventForGrade(e, grade)).sort((a, b) => a.date.localeCompare(b.date));
  return midterms.length > 0 ? midterms[0].date : null;
};

const findSecondTestStartDate = (events: CalendarEvent[], grade: number): string | null => {
  const finals = events.filter((e) => e.type === 'final' && isEventForGrade(e, grade)).sort((a, b) => a.date.localeCompare(b.date));
  return finals.length > 0 ? finals[0].date : null;
};

const recalculateSessionNumbers = (
  sessions: ClassSession[],
  events: CalendarEvent[],
  grade: number,
): ClassSession[] => {
  const firstTestStart = findFirstTestStartDate(events, grade);
  const secondTestStart = findSecondTestStartDate(events, grade);
  const sorted = sessions.map((s) => ({ ...s })).sort((a, b) =>
    a.date !== b.date ? a.date.localeCompare(b.date) : a.period - b.period,
  );
  let cntB = 0, cntM = 0, cntA = 0;
  const lastDate = { before_first: '', between_first_second: '', after_second: '' };
  for (const s of sorted) {
    if (s.period === 0 || (s.academicEvent && s.sessionNumber === null)) continue;
    let seg: ExamSegment;
    if (firstTestStart && s.date < firstTestStart) seg = 'before_first';
    else if (firstTestStart && secondTestStart && s.date >= firstTestStart && s.date < secondTestStart) seg = 'between_first_second';
    else if (secondTestStart && s.date >= secondTestStart) seg = 'after_second';
    else if (firstTestStart && !secondTestStart && s.date >= firstTestStart) seg = 'between_first_second';
    else seg = 'before_first';
    if (seg === 'before_first') { if (lastDate.before_first !== s.date) { cntB++; lastDate.before_first = s.date; } s.sessionNumber = cntB; }
    else if (seg === 'between_first_second') { if (lastDate.between_first_second !== s.date) { cntM++; lastDate.between_first_second = s.date; } s.sessionNumber = cntM; }
    else { if (lastDate.after_second !== s.date) { cntA++; lastDate.after_second = s.date; } s.sessionNumber = cntA; }
    s.segment = seg;
  }
  return sorted;
};

// ============================================================
// 3. 가짜 DB (In-Memory)
// ============================================================
let nextId = 1;
const fakeDB: ClassSession[] = [];

function dbSnapshot(): ClassSession[] {
  return JSON.parse(JSON.stringify(fakeDB));
}

// ============================================================
// 4. Mock Storage — 실제 storage 메서드와 동일한 시그니처
// ============================================================
const mockStorage = {
  async getClassSessions(
    _schoolId: string, _year: number, _semester: 1 | 2,
    teacherId: string, grade: number, classNumber: number, subject: string,
  ): Promise<ClassSession[]> {
    return dbSnapshot().filter(
      (s) => s.teacherId === teacherId && s.grade === grade
        && s.classNumber === classNumber && s.subject === subject,
    );
  },

  async getClassSessionsByTeacherAndDateRange(
    _schoolId: string, _year: number, _semester: 1 | 2,
    teacherId: string, dateFrom: string, dateTo: string,
  ): Promise<ClassSession[]> {
    return dbSnapshot().filter(
      (s) => s.teacherId === teacherId && s.date >= dateFrom && s.date <= dateTo,
    );
  },

  /**
   * saveClassSessions — 실제 storage.ts 로직을 그대로 재현
   * (Supabase 호출 대신 fakeDB 배열 조작)
   */
  async saveClassSessions(
    schoolId: string, year: number, semester: 1 | 2,
    teacherId: string, teacherName: string,
    grade: number, classNumber: number, subject: string,
    sessions: ClassSession[],
  ): Promise<void> {
    if (!sessions || sessions.length === 0) return;

    // 1) 기존 세션 조회 (subject 포함!)
    const existing = fakeDB.filter(
      (s) => s.schoolId === schoolId && s.year === year && s.semester === semester
        && s.teacherId === teacherId && s.grade === grade
        && s.classNumber === classNumber && s.subject === subject,
    );

    // 2) lookup 맵
    const existingById = new Map(existing.map((r) => [r.id, r]));
    const existingByDP = new Map(existing.map((r) => [`${r.date}::${r.period}`, r]));

    // 3) 매칭
    const matchedIds = new Set<string>();
    const toUpdate: ClassSession[] = [];
    const toInsert: ClassSession[] = [];

    for (const session of sessions) {
      const row: ClassSession = {
        ...session,
        schoolId, year, semester,
        teacherId, teacherName,
        grade, classNumber, subject,
      };

      let matched: ClassSession | undefined;
      if (session.id) matched = existingById.get(session.id);
      if (!matched) matched = existingByDP.get(`${session.date}::${session.period}`);

      if (matched && matched.id) {
        matchedIds.add(matched.id);
        row.id = matched.id;
        // content 보존
        if (!row.content && matched.content) {
          row.content = matched.content;
        }
        toUpdate.push(row);
      } else {
        row.id = `fake-${nextId++}`;
        toInsert.push(row);
      }
    }

    // 4) UPSERT (안전 순서: update → insert → delete)
    for (const upd of toUpdate) {
      const idx = fakeDB.findIndex((r) => r.id === upd.id);
      if (idx >= 0) fakeDB[idx] = upd;
    }

    // 5) INSERT
    for (const ins of toInsert) {
      fakeDB.push(ins);
    }

    // 6) DELETE orphans (마지막)
    const orphanIds = existing.filter((r) => r.id && !matchedIds.has(r.id)).map((r) => r.id);
    for (const oid of orphanIds) {
      const idx = fakeDB.findIndex((r) => r.id === oid);
      if (idx >= 0) fakeDB.splice(idx, 1);
    }
  },
};

// ============================================================
// 5. applyWeeklyOverride — 실제 sessionProcessor.ts 로직 재현
//    (storage 호출만 mockStorage로 교체)
// ============================================================
async function applyWeeklyOverride(params: {
  schoolId: string; year: number; semester: 1 | 2;
  teacherId: string; teacherName: string;
  weekStartDate: string;
  overrideEntries: OverrideEntry[];
  calendar: SavedCalendar;
}): Promise<{ preservedContent: number; lostContent: number }> {
  const { schoolId, year, semester, teacherId, teacherName, weekStartDate, overrideEntries, calendar } = params;
  const events = calendar.events || [];

  // 1) 주간 날짜 (월~금)
  const start = new Date(weekStartDate + 'T00:00:00');
  const weekDates: string[] = [];
  for (let i = 0; i < 5; i++) {
    const d = new Date(start);
    d.setDate(start.getDate() + i);
    weekDates.push(formatDate(d));
  }
  const weekDateSet = new Set(weekDates);

  // 2) 그룹핑 (override 입력이 있는 과목만)
  const groups = new Map<string, OverrideEntry[]>();
  for (const e of overrideEntries) {
    const k = `${e.grade}::${e.classNumber}::${e.subject}`;
    const g = groups.get(k) ?? [];
    g.push(e);
    groups.set(k, g);
  }

  let preservedContent = 0;
  let lostContent = 0;

  for (const [gk, entries] of groups.entries()) {
    const [gs, cs, subj] = gk.split('::');
    const gr = parseInt(gs), cn = parseInt(cs);

    // 4a) 전체 기존 세션
    const all = await mockStorage.getClassSessions(schoolId, year, semester, teacherId, gr, cn, subj);

    // 4b) segment::sessionNumber → content 맵
    const contentMap = new Map<string, string>();
    for (const s of all) {
      if (s.content?.trim() && s.sessionNumber != null && s.segment) {
        const k = `${s.segment}::${s.sessionNumber}`;
        if (!contentMap.has(k)) contentMap.set(k, s.content);
      }
    }

    const weekContentCount = all.filter((s) => weekDateSet.has(s.date) && s.content?.trim()).length;

    // 4c) 주간 외 세션
    const nonWeek = all.filter((s) => !weekDateSet.has(s.date));

    // 4d) 새 주간 세션
    const newWeek: ClassSession[] = [];
    for (const e of entries) {
      const dateStr = weekDates[e.dayOfWeek - 1];
      if (!dateStr) continue;
      const d = new Date(dateStr + 'T00:00:00');
      const { isNonClass: nc, eventName: ev } = isNonClassDay(d, events, gr);
      newWeek.push({
        sessionNumber: nc ? null : 0,
        date: dateStr,
        dayOfWeek: getDayOfWeekName(d.getDay()),
        period: e.period,
        classInfo: `${gr}${String(cn).padStart(2, '0')} ${subj}`,
        academicEvent: nc ? ev : '',
        content: '',
        isBeforeFirstTest: false,
      });
    }

    // 4e) 합치기 + 회차 재계산
    const recalc = recalculateSessionNumbers([...nonWeek, ...newWeek], events, gr);

    // 4f) content 복원
    let gp = 0;
    for (const s of recalc) {
      if (s.content?.trim()) continue;
      if (s.sessionNumber != null && s.segment) {
        const k = `${s.segment}::${s.sessionNumber}`;
        const p = contentMap.get(k);
        if (p) { s.content = p; gp++; }
      }
    }
    preservedContent += gp;
    lostContent += Math.max(0, weekContentCount - gp);

    // 4g) 저장
    if (recalc.length > 0) {
      await mockStorage.saveClassSessions(schoolId, year, semester, teacherId, teacherName, gr, cn, subj, recalc);
    }
  }

  return { preservedContent, lostContent };
}

// ============================================================
// 6. 테스트 실행
// ============================================================
const SCHOOL = 'school-001';
const YEAR = 2026;
const SEM: 1 | 2 = 1;
const TEACHER = 'teacher-A';
const TNAME = 'A교사';

// 학사일정: 1차 지필 4/20 (한참 뒤라서 현재 구간 = before_first)
const calendar: SavedCalendar = {
  id: 'cal-1', schoolId: SCHOOL, schoolName: '테스트고', year: YEAR, semester: SEM,
  events: [
    { id: 'ev-open', date: '2026-03-02', type: 'opening', name: '개학식', grades: [] },
    { id: 'ev-mid', date: '2026-04-20', type: 'midterm', name: '1차지필', grades: [3] },
  ],
  createdAt: '', updatedAt: '', savedAt: '',
};

function seedDB() {
  fakeDB.length = 0;
  nextId = 1;

  // ─── 지구과학 : 이번 주 수~금 ───
  // 수(3/25) 1교시 = 1회차, content="빅뱅 우주론"
  fakeDB.push({
    id: 'geo-1', sessionNumber: 1, date: '2026-03-25', dayOfWeek: '수요일', period: 1,
    classInfo: '306 지구과학', academicEvent: '', content: '빅뱅 우주론',
    isBeforeFirstTest: true, segment: 'before_first',
    schoolId: SCHOOL, year: YEAR, semester: SEM, teacherId: TEACHER, teacherName: TNAME,
    grade: 3, classNumber: 6, subject: '지구과학',
  });
  // 목(3/26) 2교시 = 2회차, content="항성의 진화"
  fakeDB.push({
    id: 'geo-2', sessionNumber: 2, date: '2026-03-26', dayOfWeek: '목요일', period: 2,
    classInfo: '306 지구과학', academicEvent: '', content: '항성의 진화',
    isBeforeFirstTest: true, segment: 'before_first',
    schoolId: SCHOOL, year: YEAR, semester: SEM, teacherId: TEACHER, teacherName: TNAME,
    grade: 3, classNumber: 6, subject: '지구과학',
  });
  // 금(3/27) 3교시 = 3회차, content="외계행성 탐사"
  fakeDB.push({
    id: 'geo-3', sessionNumber: 3, date: '2026-03-27', dayOfWeek: '금요일', period: 3,
    classInfo: '306 지구과학', academicEvent: '', content: '외계행성 탐사',
    isBeforeFirstTest: true, segment: 'before_first',
    schoolId: SCHOOL, year: YEAR, semester: SEM, teacherId: TEACHER, teacherName: TNAME,
    grade: 3, classNumber: 6, subject: '지구과학',
  });

  // ─── 물리학 : 이번 주 월,수 ───
  // 월(3/23) 4교시 = 1회차, content="뉴턴의 운동법칙"
  fakeDB.push({
    id: 'phys-1', sessionNumber: 1, date: '2026-03-23', dayOfWeek: '월요일', period: 4,
    classInfo: '306 물리학', academicEvent: '', content: '뉴턴의 운동법칙',
    isBeforeFirstTest: true, segment: 'before_first',
    schoolId: SCHOOL, year: YEAR, semester: SEM, teacherId: TEACHER, teacherName: TNAME,
    grade: 3, classNumber: 6, subject: '물리학',
  });
  // 수(3/25) 5교시 = 2회차, content="만유인력"
  fakeDB.push({
    id: 'phys-2', sessionNumber: 2, date: '2026-03-25', dayOfWeek: '수요일', period: 5,
    classInfo: '306 물리학', academicEvent: '', content: '만유인력',
    isBeforeFirstTest: true, segment: 'before_first',
    schoolId: SCHOOL, year: YEAR, semester: SEM, teacherId: TEACHER, teacherName: TNAME,
    grade: 3, classNumber: 6, subject: '물리학',
  });
}

function printDB(label: string) {
  console.log(`\n${'='.repeat(70)}`);
  console.log(`  ${label}`);
  console.log('='.repeat(70));
  const subjects = [...new Set(fakeDB.map((s) => s.subject))].sort();
  for (const subj of subjects) {
    const rows = fakeDB
      .filter((s) => s.subject === subj)
      .sort((a, b) => a.date.localeCompare(b.date) || a.period - b.period);
    console.log(`\n  [${subj}] (${rows.length}행)`);
    console.log('  ┌─────────┬──────────────┬──────┬───────┬──────────────────────┐');
    console.log('  │ ID      │ 날짜         │ 교시 │ 회차  │ 수업내용(content)    │');
    console.log('  ├─────────┼──────────────┼──────┼───────┼──────────────────────┤');
    for (const r of rows) {
      const id = (r.id ?? '').padEnd(7).slice(0, 7);
      const seg = r.segment ? r.segment.slice(0, 6) : '      ';
      const sn = r.sessionNumber != null ? String(r.sessionNumber).padStart(2) : '--';
      const cont = (r.content || '(빈칸)').padEnd(20).slice(0, 20);
      console.log(`  │ ${id} │ ${r.date} ${r.dayOfWeek?.slice(0,1) ?? ' '} │  ${String(r.period).padStart(2)}  │ ${seg.slice(0,3)}#${sn} │ ${cont} │`);
    }
    console.log('  └─────────┴──────────────┴──────┴───────┴──────────────────────┘');
  }
}

// ============================================================
// 메인 테스트
// ============================================================
async function main() {
  console.log('╔══════════════════════════════════════════════════════════════════╗');
  console.log('║  변동 시간표 + UPSERT 통합 테스트 (Supabase 미연결, Mock DB)    ║');
  console.log('╚══════════════════════════════════════════════════════════════════╝');

  // ── 초기 데이터 세팅 ──
  seedDB();
  printDB('BEFORE: 초기 DB 상태 (변동 적용 전)');

  console.log('\n──── 시나리오 ────');
  console.log('  지구과학 시간표가 변동됨 (날짜+교시 모두 변경):');
  console.log('    수(3/25) 1교시 → 화(3/24) 3교시  (빅뱅 우주론)');
  console.log('    목(3/26) 2교시 → 목(3/26) 5교시  (항성의 진화)');
  console.log('    금(3/27) 3교시 → 금(3/27) 4교시  (외계행성 탐사)');
  console.log('  물리학은 변동 없음 (override 입력 자체가 없음)');

  // ── 변동 시간표 적용 ──
  // 이번 주 월요일 = 2026-03-23
  const result = await applyWeeklyOverride({
    schoolId: SCHOOL, year: YEAR, semester: SEM,
    teacherId: TEACHER, teacherName: TNAME,
    weekStartDate: '2026-03-23',
    overrideEntries: [
      // 지구과학만 변동 (물리학은 입력 안 함!)
      { grade: 3, classNumber: 6, subject: '지구과학', dayOfWeek: 2, period: 3 }, // 화 3교시
      { grade: 3, classNumber: 6, subject: '지구과학', dayOfWeek: 4, period: 5 }, // 목 5교시
      { grade: 3, classNumber: 6, subject: '지구과학', dayOfWeek: 5, period: 4 }, // 금 4교시
    ],
    calendar,
  });

  printDB('AFTER: 변동 시간표 적용 후 DB 상태');

  // ── 검증 ──
  console.log('\n' + '='.repeat(70));
  console.log('  검증 결과');
  console.log('='.repeat(70));

  // 검증 1: 물리학 데이터 보존
  const physRows = fakeDB.filter((s) => s.subject === '물리학');
  const physOriginal = physRows.length === 2
    && physRows.some((s) => s.id === 'phys-1' && s.content === '뉴턴의 운동법칙')
    && physRows.some((s) => s.id === 'phys-2' && s.content === '만유인력');

  console.log(`\n  [검증 1] 물리학 데이터 원본 그대로 보존?`);
  console.log(`    행 수: ${physRows.length} (기대: 2)`);
  console.log(`    phys-1 content: "${physRows.find((s) => s.id === 'phys-1')?.content}" (기대: "뉴턴의 운동법칙")`);
  console.log(`    phys-2 content: "${physRows.find((s) => s.id === 'phys-2')?.content}" (기대: "만유인력")`);
  console.log(`    → ${physOriginal ? '✅ PASS: 물리학 완벽 보존' : '❌ FAIL: 물리학 데이터 손상!'}`);

  // 검증 2: 지구과학 content 보존 (날짜/교시 변경됨)
  const geoRows = fakeDB.filter((s) => s.subject === '지구과학').sort((a, b) => a.date.localeCompare(b.date) || a.period - b.period);
  const geo1 = geoRows.find((s) => s.sessionNumber === 1 && s.segment === 'before_first');
  const geo2 = geoRows.find((s) => s.sessionNumber === 2 && s.segment === 'before_first');
  const geo3 = geoRows.find((s) => s.sessionNumber === 3 && s.segment === 'before_first');

  console.log(`\n  [검증 2] 지구과학 content가 회차 기준으로 보존?`);
  console.log(`    1회차: date=${geo1?.date}, period=${geo1?.period}, content="${geo1?.content}" (기대: "빅뱅 우주론")`);
  console.log(`    2회차: date=${geo2?.date}, period=${geo2?.period}, content="${geo2?.content}" (기대: "항성의 진화")`);
  console.log(`    3회차: date=${geo3?.date}, period=${geo3?.period}, content="${geo3?.content}" (기대: "외계행성 탐사")`);

  const geoContentOk =
    geo1?.content === '빅뱅 우주론' &&
    geo2?.content === '항성의 진화' &&
    geo3?.content === '외계행성 탐사';
  console.log(`    → ${geoContentOk ? '✅ PASS: 날짜/교시가 바뀌어도 content 완벽 보존' : '❌ FAIL: content 소실 발생!'}`);

  // 검증 3: 지구과학 날짜/교시가 실제로 변경되었는지
  const geoMoved =
    geo1?.date === '2026-03-24' && geo1?.period === 3 &&   // 화 3교시
    geo2?.date === '2026-03-26' && geo2?.period === 5 &&   // 목 5교시
    geo3?.date === '2026-03-27' && geo3?.period === 4;     // 금 4교시
  console.log(`\n  [검증 3] 지구과학 날짜/교시가 올바르게 변경?`);
  console.log(`    1회차 → ${geo1?.date} ${geo1?.period}교시 (기대: 2026-03-24 화 3교시)`);
  console.log(`    2회차 → ${geo2?.date} ${geo2?.period}교시 (기대: 2026-03-26 목 5교시)`);
  console.log(`    3회차 → ${geo3?.date} ${geo3?.period}교시 (기대: 2026-03-27 금 4교시)`);
  console.log(`    → ${geoMoved ? '✅ PASS: 날짜/교시 정상 변경' : '❌ FAIL: 날짜/교시 변경 불일치'}`);

  // 검증 4: applyWeeklyOverride 반환값
  console.log(`\n  [검증 4] applyWeeklyOverride 반환값`);
  console.log(`    preservedContent: ${result.preservedContent} (기대: 3)`);
  console.log(`    lostContent: ${result.lostContent} (기대: 0)`);
  const retOk = result.preservedContent === 3 && result.lostContent === 0;
  console.log(`    → ${retOk ? '✅ PASS' : '❌ FAIL'}`);

  // 최종 결과
  const allPass = physOriginal && geoContentOk && geoMoved && retOk;
  console.log(`\n${'═'.repeat(70)}`);
  console.log(allPass
    ? '  🎉 전체 테스트 PASS — 물리학 격리 + 지구과학 content 보존 + 날짜 변경 모두 정상'
    : '  💥 일부 테스트 FAIL — 위 로그를 확인하세요',
  );
  console.log('═'.repeat(70));

  process.exit(allPass ? 0 : 1);
}

main().catch((err) => {
  console.error('테스트 실행 중 예외 발생:', err);
  process.exit(1);
});
