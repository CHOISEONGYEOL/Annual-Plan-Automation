// src/infra/supabase/sessionProcessor.ts

import { storage } from './storage';
import {
  generateClassSessions as generateClassSessionsForClass,
  getDayOfWeekName,
  isNonClassDay,
  recalculateSessionNumbers,
} from '../../utils/scheduleMatcher';
import { formatDate } from '../../utils/holidays';
import type { ClassSchedule, SavedCalendar, ClassSession, ExamSegment } from '../../types';
import {
  analyzeCommonPlanForSegment,
  applyTemplateToSessions,
  LessonPlanTemplateRow,
} from '../../core/domain/sessions';

/**
 * 한 학교 / 학년도 / 학기의 모든 교사·학급에 대해
 * teacher_schedules + calendar 를 조합하여
 * class_sessions 테이블을 자동 생성하는 처리 함수.
 *
 * @returns 생성된(저장 시도한) ClassSession의 총 개수
 */
export async function processAllClassSessions(
  schoolId: string,
  year: number,
  semester: 1 | 2,
): Promise<number> {
  console.log('[sessionProcessor] start', { schoolId, year, semester });

  // 1) 해당 학기의 전체 교사 시간표 로드
  const schedules: ClassSchedule[] = await storage.getTeacherSchedules(schoolId, year, semester);
  console.log('[sessionProcessor] fetched schedules', { length: schedules.length });

  if (!schedules || schedules.length === 0) {
    console.warn(
      '[sessionProcessor] No teacher_schedules found for',
      { schoolId, year, semester },
    );
    return 0;
  }

  // 2) 해당 학기의 학사일정 로드
  const calendar: SavedCalendar | null = await storage.getCalendarFor(schoolId, year, semester);
  console.log(
    '[sessionProcessor] fetched calendar',
    calendar ? { id: calendar.id, events: calendar.events.length } : null,
  );

  if (!calendar) {
    console.warn(
      '[sessionProcessor] No calendar found for',
      { schoolId, year, semester },
    );
    return 0;
  }

  // 3) (teacherId, grade, classNumber) 기준으로 시간표 그룹핑
  type GroupKey = string;
  const groups = new Map<GroupKey, ClassSchedule[]>();

  const makeKey = (s: ClassSchedule): GroupKey =>
    `${s.teacherId}::${s.grade}::${s.classNumber}`;

  for (const schedule of schedules) {
    const key = makeKey(schedule);
    const existing = groups.get(key);
    if (existing) {
      existing.push(schedule);
    } else {
      groups.set(key, [schedule]);
    }
  }

  console.log('[sessionProcessor] grouped schedules', {
    groupCount: groups.size,
  });

  // 생성된 세션 총 개수
  let totalSessions = 0;

  // 4) 각 그룹(= 특정 교사/학급)에 대해 수업 일정 생성 + 저장
  for (const [key, groupSchedules] of groups.entries()) {
    if (groupSchedules.length === 0) continue;

    const sample = groupSchedules[0];
    const { teacherId, teacherName, grade, classNumber, subject } = sample;

    console.log('[sessionProcessor] processing group', {
      key,
      teacherId,
      teacherName,
      grade,
      classNumber,
      subject,
      scheduleCount: groupSchedules.length,
    });

    try {
      // 도메인 로직: 한 교사/학급에 대한 수업 회차 생성
      const classSessions = generateClassSessionsForClass(
        teacherId,
        grade,
        classNumber,
        schoolId,
        year,
        semester,
        groupSchedules,
        calendar,
      );

      console.log('[sessionProcessor] generated sessions', {
        key,
        count: classSessions.length,
      });

      if (!classSessions || classSessions.length === 0) {
        console.warn(
          '[sessionProcessor] No class sessions generated for group',
          { key, teacherId, grade, classNumber, subject },
        );
        continue;
      }

      totalSessions += classSessions.length;

      // Infra 저장: 기존 per-class 저장 유틸 재사용
      console.log('[sessionProcessor] saving sessions', {
        key,
        teacherId,
        grade,
        classNumber,
        subject,
        count: classSessions.length,
      });

      await storage.saveClassSessions(
        schoolId,
        year,
        semester,
        teacherId,
        teacherName,
        grade,
        classNumber,
        subject,
        classSessions,
      );

      console.log(
        '[sessionProcessor] Saved class sessions for',
        { teacherId, teacherName, grade, classNumber, subject },
      );
    } catch (error) {
      console.error(
        '[sessionProcessor] Error processing group',
        { key, teacherId, grade, classNumber, subject, error },
      );
      // 에러가 나도 다른 그룹은 계속 진행
    }
  }

  console.log('[sessionProcessor] done', {
    schoolId,
    year,
    semester,
    totalSessions,
  });

  return totalSessions;
}

/**
 * 공통 수업 계획 템플릿을 실제 class_sessions에 적용하는 배치 함수.
 *
 * - 대상: 특정 학교 / 학년도 / 학기 / 교사 / 학년 / 과목 / 구간(segment)
 * - 동작:
 *   1) 해당 조건의 class_sessions를 모두 조회
 *   2) 최소 회차 계산 (반이 2개 이상인 경우에만)
 *   3) lesson_plan_templates 조회
 *   4) 도메인 함수로 ClassSession[]에 content 적용
 *   5) 반(class_number)별로 저장 (기존 saveClassSessions를 활용)
 */
export async function applyLessonTemplateToClassSessions(params: {
  schoolId: string;
  year: number;
  semester: 1 | 2;
  teacherId: string;
  grade: number;
  subject: string;
  segment: ExamSegment;           // 예: 'before_first'
  extraSessionsContent?: string;  // 최소 회차 이후 회차 내용 (예: '자습')
}): Promise<void> {
  const {
    schoolId,
    year,
    semester,
    teacherId,
    grade,
    subject,
    segment,
    extraSessionsContent,
  } = params;

  console.log('[applyLessonTemplateToClassSessions] start', params);

  // 1) 여러 반의 세션 모두 조회
  const sessions = await storage.getClassSessionsByTeacherGradeSubject(
    schoolId,
    year,
    semester,
    teacherId,
    grade,
    subject,
  );

  if (sessions.length === 0) {
    console.log('[applyLessonTemplateToClassSessions] no sessions found');
    return;
  }

  // 2) 공통 계획 분석 (최소 회차, 반 개수 등)
  const analysis = analyzeCommonPlanForSegment(sessions, segment);

  if (!analysis.canUseCommonPlan || !analysis.minCount) {
    console.log(
      '[applyLessonTemplateToClassSessions] cannot use common plan',
      analysis,
    );
    return;
  }

  const minCount = analysis.minCount;

  // 3) 템플릿 조회
  const templates = await storage.getLessonPlanTemplates(
    schoolId,
    year,
    semester,
    teacherId,
    grade,
    subject,
    segment,
  );

  if (templates.length === 0) {
    console.log('[applyLessonTemplateToClassSessions] no templates found');
    return;
  }

  // LessonPlanTemplateRow 형태로 변환 (segment, sessionIndex, content만 사용)
  const templateRows: LessonPlanTemplateRow[] = templates.map((t) => ({
    segment: t.segment,
    sessionIndex: t.sessionIndex,
    content: t.content,
  }));

  // 4) 도메인 함수로 세션에 템플릿 적용
  const updatedSessions = applyTemplateToSessions(
    sessions,
    segment,
    templateRows,
    minCount,
    extraSessionsContent,
  );

  // 5) 반(class_number)별로 묶어서 저장
  const sessionsByClass = new Map<number, ClassSession[]>();

  for (const s of updatedSessions) {
    if (s.classNumber == null) continue;
    const list = sessionsByClass.get(s.classNumber) ?? [];
    list.push(s);
    sessionsByClass.set(s.classNumber, list);
  }

  for (const [classNumber, classSessions] of sessionsByClass.entries()) {
    const teacherName = classSessions[0]?.teacherName ?? '';
    const subj = classSessions[0]?.subject ?? subject;

    console.log(
      '[applyLessonTemplateToClassSessions] saving class',
      classNumber,
      'sessions:',
      classSessions.length,
    );

    await storage.saveClassSessions(
      schoolId,
      year,
      semester,
      teacherId,
      teacherName,
      grade,
      classNumber,
      subj,
      classSessions,
    );
  }

  console.log('[applyLessonTemplateToClassSessions] done');
}

// ================================================================
// 변동 시간표 적용 (주간 Override)
// ================================================================

export interface OverrideEntry {
  grade: number;
  classNumber: number;
  subject: string;
  dayOfWeek: number; // 1=월 ... 5=금
  period: number;
}

/**
 * 변동 시간표(주간 Override)를 적용하는 함수.
 *
 * 핵심 개선:
 * 1. content 매칭 키를 `date::period` 대신 `segment::sessionNumber`로 사용
 *    → 날짜/교시가 바뀌어도 해당 회차의 수업 내용이 보존됨
 * 2. saveClassSessions가 UPSERT 기반이므로 다른 과목 데이터를 건드리지 않음
 */
export async function applyWeeklyOverride(params: {
  schoolId: string;
  year: number;
  semester: 1 | 2;
  teacherId: string;
  teacherName: string;
  weekStartDate: string; // YYYY-MM-DD (월요일)
  overrideEntries: OverrideEntry[];
  calendar: SavedCalendar;
}): Promise<{ preservedContent: number; lostContent: number }> {
  const {
    schoolId, year, semester, teacherId, teacherName,
    weekStartDate, overrideEntries, calendar,
  } = params;

  const events = calendar.events || [];

  // 1) 주간 날짜 계산 (월~금, 5일)
  const startDate = new Date(weekStartDate + 'T00:00:00');
  const weekDates: string[] = [];
  for (let i = 0; i < 5; i++) {
    const d = new Date(startDate);
    d.setDate(startDate.getDate() + i);
    weekDates.push(formatDate(d));
  }
  const weekDateSet = new Set(weekDates);
  console.log('[applyWeeklyOverride] weekDates', weekDates);

  // 2) Override entries를 grade::classNumber::subject 그룹으로 분류
  const overrideGroups = new Map<string, OverrideEntry[]>();
  for (const entry of overrideEntries) {
    const key = `${entry.grade}::${entry.classNumber}::${entry.subject}`;
    const group = overrideGroups.get(key) ?? [];
    group.push(entry);
    overrideGroups.set(key, group);
  }

  // 3) Override 입력이 있는 과목만 처리 대상
  //    기존 주간 세션이 있더라도 override 입력이 없는 과목(예: 물리학)은
  //    절대 건드리지 않음 → 데이터 격리 보장

  let preservedContent = 0;
  let lostContent = 0;

  // 4) 각 학급/과목 그룹별 처리
  for (const [groupKey, groupEntries] of overrideGroups.entries()) {
    const [gradeStr, classStr, subject] = groupKey.split('::');
    const grade = parseInt(gradeStr, 10);
    const classNumber = parseInt(classStr, 10);

    // 4a) 해당 학급의 전체 기존 세션 조회
    const allSessions = await storage.getClassSessions(
      schoolId, year, semester, teacherId, grade, classNumber, subject,
    );

    // 4b) ★ 핵심: segment::sessionNumber 기준 content 맵 구성
    //     → 날짜/교시가 바뀌어도 회차(segment + sessionNumber)가 같으면 content 보존
    const contentBySessionKey = new Map<string, string>();
    for (const s of allSessions) {
      if (s.content && s.content.trim() && s.sessionNumber != null && s.segment) {
        const key = `${s.segment}::${s.sessionNumber}`;
        // 같은 키가 여러 개일 수 있음(같은 날 여러 교시) → 첫 번째만 사용
        if (!contentBySessionKey.has(key)) {
          contentBySessionKey.set(key, s.content);
        }
      }
    }

    // 기존에 content가 있었던 총 개수 (주간 범위 내)
    const existingWeekContentCount = allSessions.filter(
      (s) => weekDateSet.has(s.date) && s.content && s.content.trim(),
    ).length;

    // 4c) 해당 주를 제외한 기존 세션 (그대로 보존)
    const nonWeekSessions = allSessions.filter((s) => !weekDateSet.has(s.date));

    // 4d) Override entries로 새 주간 세션 생성
    const newWeekSessions: ClassSession[] = [];
    for (const entry of groupEntries) {
      const dateStr = weekDates[entry.dayOfWeek - 1];
      if (!dateStr) continue;

      const date = new Date(dateStr + 'T00:00:00');
      const { isNonClass, eventName } = isNonClassDay(date, events, grade);
      const classInfo = `${grade}${String(classNumber).padStart(2, '0')} ${subject}`;

      newWeekSessions.push({
        sessionNumber: isNonClass ? null : 0, // 회차는 아래에서 재계산
        date: dateStr,
        dayOfWeek: getDayOfWeekName(date.getDay()),
        period: entry.period,
        classInfo,
        academicEvent: isNonClass ? eventName : '',
        content: '', // 아래에서 session key로 매칭
        isBeforeFirstTest: false,
      });
    }

    // 4e) 합치기 + 회차(sessionNumber) 재계산
    const combined = [...nonWeekSessions, ...newWeekSessions];
    const recalculated = recalculateSessionNumbers(combined, events, grade);

    // 4f) ★ 핵심: segment::sessionNumber로 기존 content 복원
    let groupPreserved = 0;
    for (const session of recalculated) {
      // content가 이미 있는 행(nonWeekSessions에서 온 행)은 건드리지 않음
      if (session.content && session.content.trim()) continue;

      if (session.sessionNumber != null && session.segment) {
        const key = `${session.segment}::${session.sessionNumber}`;
        const preserved = contentBySessionKey.get(key);
        if (preserved) {
          session.content = preserved;
          groupPreserved++;
        }
      }
    }

    preservedContent += groupPreserved;
    lostContent += Math.max(0, existingWeekContentCount - groupPreserved);

    // 4g) 저장 (UPSERT 기반 saveClassSessions 사용)
    if (recalculated.length > 0) {
      const tName = recalculated.find((s) => s.teacherName)?.teacherName || teacherName;
      await storage.saveClassSessions(
        schoolId, year, semester, teacherId, tName,
        grade, classNumber, subject, recalculated,
      );
    }
  }

  console.log('[applyWeeklyOverride] done', { preservedContent, lostContent });
  return { preservedContent, lostContent };
}