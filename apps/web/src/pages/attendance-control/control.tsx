// Attendance control (FR-021; E07): attendance across the role's scope, filtered by department, location, status, shift,
// date, employee and minutes, in pages with the total and a matching export. One day opens with its untouched source
// punches beside the derived result, the policy revision and why the status changed (amendments and earlier values).
// An amendment of a day needs the fact behind it on the server, and a day a processed payroll used is final. E07, decided
// under owner delegation, 6 Nov 2026 (I-78 item 6): the organisation and the working organisation are the company the role
// acts for, so they are shown, not chosen; the entity is what the minute comparison measures (worked, scheduled, shortfall,
// late or overtime-candidate minutes). The server re-checks everything.
//
// FR-022 end-of-day processing (decided under owner delegation, 6 Nov 2026, docs/03 I-96 item 1): a holder of the processing duty
// processes a chosen work date from here. The run is queued as a background job over the role's scope, and its counts and any
// employee it could not process are shown below the form. Nothing schedules it: DF09 keeps scheduling off except notifications and
// the biometric fetch.
//
// BR-037 (I-96 item 2): the punches stored after a processed payroll used their day wait at the foot of the screen, for the amendment
// duty to resolve each in the open period. The locked day itself never changes.

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useEffect, useState } from 'react';
import { FilterBar, FormField, FormGrid } from '@/components/form-field';
import { Hint } from '@/components/hint';
import { RowActions, RowActionsCell } from '@/components/row-actions';
import { StatusNote } from '@/components/status-note';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { api, formatDate, idempotencyKey } from '../../api';
import { useSession } from '../../session';
import { Badge, Empty, ErrorNote, LIST_PAGE_SIZE, Pager, pageParams, Section, WarningNote } from '../../ui';
import { BulkJobStatus, useBulkJob } from '../bulk-jobs';
import { keepOnPage, ReportExport } from '../leave-admin';
import { MasterFilter, type MasterOption, STATUSES, statusText } from './shared';

/** FR-022: the duty that runs attendance processing (attendance/routes.ts POST /attendance/processing). */
const PROCESS = 'attendance.process.operational';
/** BR-037: the duty that amends attendance, which also reads and resolves the late punches of payroll-locked days. */
const AMEND = 'attendance.amend.operational';
/** A form opened below a row's buttons. */
const BELOW_BUTTONS = 'mt-3';

interface ControlRow {
  id: string;
  employeeId: string;
  employeeCode: string;
  employeeName: string;
  departmentCode: string | null;
  locationCode: string | null;
  workDate: string;
  status: string;
  workedMinutes: number;
  scheduledNetMinutes: number;
  late: boolean;
  lateMinutes?: number | null;
  earlyDeparture: boolean;
  /** 0265: minutes before the scheduled end on an early-departure day (none on a day evaluated before it). */
  earlyDepartureMinutes?: number | null;
  overtimeCandidateMinutes?: number | null;
  exceptionCode: string | null;
  amended: boolean;
  version: number;
  shiftCode: string | null;
  policyCode: string;
  policyRevision: number;
  payrollLocked: boolean;
}
interface DayView {
  derived: { status: string; workedMinutes: number; scheduledNetMinutes: number; exceptionCode: string | null; shiftCode: string | null; policyCode: string; policyRevision: number };
  punches: { occurredAt: string; direction: string; sourceKind: string }[];
}
interface ChangeLog {
  items: { occurredAt: string; oldStatus: string; newStatus: string; reason?: string; actorUserId: string }[];
  revisions: { occurredAt: string; cause: 'PROCESSING' | 'AMENDMENT'; status: string; workedMinutes: number; exceptionCode: string | null; policyCode: string; policyRevision: number }[];
}

/** An amendment sets a reviewed outcome: every status but EXCEPTION. */
const AMENDABLE = STATUSES.filter((s) => s !== 'EXCEPTION');
const NEEDS_FACT = 'Leave and on-duty need an approved request on this date; holiday and weekly off need that calendar fact.';
const formatInstant = (value: string) => new Date(value).toLocaleString();

interface Filters {
  from: string;
  to: string;
  search: string;
  departmentId: string;
  locationId: string;
  status: string;
  shiftId: string;
  minuteField: string;
  minuteOp: string;
  minuteValue: string;
}
const noFilters: Filters = { from: '', to: '', search: '', departmentId: '', locationId: '', status: '', shiftId: '', minuteField: '', minuteOp: '', minuteValue: '' };

/** Only what is filled in, and the minute comparison only when whole. */
function activeFilters(f: Filters): Record<string, string | number> {
  const { minuteField, minuteOp, minuteValue, ...rest } = f;
  const given = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== '')) as Record<string, string | number>;
  return minuteField && minuteOp && minuteValue !== '' ? { ...given, minuteField, minuteOp, minuteValue: Number(minuteValue) } : given;
}

function DayPanel({ row, onChanged }: { row: ControlRow; onChanged: () => void }) {
  const { can } = useSession();
  const day = useQuery({ queryKey: ['attendance-day', row.id, row.version], queryFn: () => api<DayView>(`/v1/attendance/records/${row.id}/day`) });
  const log = useQuery({ queryKey: ['attendance-log', row.id, row.version], queryFn: () => api<ChangeLog>(`/v1/attendance/records/${row.id}/amendments`) });
  const [status, setStatus] = useState<string>('PRESENT');
  const [reason, setReason] = useState('');
  const amend = useMutation({
    mutationFn: () => api(`/v1/attendance/records/${row.id}/amend`, { body: { expectedVersion: row.version, status, reason: reason.trim() } }),
    onSuccess: () => {
      setReason('');
      onChanged();
    },
  });
  return (
    <Section title={`${row.employeeCode} on ${formatDate(row.workDate)}`}>
      <ErrorNote error={day.error ?? log.error} />
      {day.data && (
        <>
          <p>
            {`Result: ${statusText(day.data.derived.status)}, ${day.data.derived.workedMinutes} of ${day.data.derived.scheduledNetMinutes} minutes, policy ${day.data.derived.policyCode} revision ${day.data.derived.policyRevision}`}
            {day.data.derived.shiftCode ? `, shift ${day.data.derived.shiftCode}` : ''}
          </p>
          <h3>Source punches</h3>
          {day.data.punches.length === 0 && <Empty>No punches in this day’s capture window.</Empty>}
          {day.data.punches.length > 0 && (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead scope="col">Time</TableHead>
                  <TableHead scope="col">Direction</TableHead>
                  <TableHead scope="col">Source</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {day.data.punches.map((p) => (
                  <TableRow key={`${p.occurredAt}:${p.direction}:${p.sourceKind}`}>
                    <TableCell>{formatInstant(p.occurredAt)}</TableCell>
                    <TableCell>{p.direction === 'IN' ? 'In' : 'Out'}</TableCell>
                    <TableCell>{p.sourceKind === 'BIOMETRIC_API' ? 'Biometric device' : 'Manual import'}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </>
      )}
      {log.data && (
        <>
          <h3>Why the status changed</h3>
          {log.data.items.length === 0 && log.data.revisions.length === 0 && <Empty>The result has not changed since it was first evaluated.</Empty>}
          <ul>
            {log.data.items.map((a) => (
              <li key={`amendment:${a.occurredAt}`}>
                {`${formatInstant(a.occurredAt)}: amended from ${statusText(a.oldStatus)} to ${statusText(a.newStatus)}`}
                {a.reason ? ` (${a.reason})` : ''}
              </li>
            ))}
            {log.data.revisions.map((v) => (
              <li key={`revision:${v.occurredAt}`}>
                {`${formatInstant(v.occurredAt)}: ${v.cause === 'PROCESSING' ? 'reprocessing replaced' : 'amendment replaced'} ${statusText(v.status)}, ${v.workedMinutes} minutes, policy ${v.policyCode} revision ${v.policyRevision}`}
                {v.exceptionCode ? `, exception ${v.exceptionCode}` : ''}
              </li>
            ))}
          </ul>
        </>
      )}
      {row.payrollLocked ? (
        <WarningNote badge="payroll locked">A processed payroll used this day, so its attendance can no longer change here.</WarningNote>
      ) : (
        can('attendance.amend.operational') && (
          <FormGrid
            onSubmit={(e: FormEvent) => {
              e.preventDefault();
              amend.mutate();
            }}
          >
            <FormField>
              Amend to
              <NativeSelect value={status} onChange={(e) => setStatus(e.target.value)}>
                {AMENDABLE.map((s) => (
                  <option key={s} value={s}>
                    {statusText(s)}
                  </option>
                ))}
              </NativeSelect>
            </FormField>
            <FormField className="col-span-full">
              Reason for the amendment
              <Input required maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
            </FormField>
            <Button type="submit" disabled={amend.isPending}>
              Amend
            </Button>
            <Hint>{NEEDS_FACT} The source punches stay as they are.</Hint>
            <ErrorNote error={amend.error} />
          </FormGrid>
        )
      )}
    </Section>
  );
}

/** A day's status with its flags: late, early departure, overtime candidate, amended, payroll locked, and any exception code. */
function StatusCell({ row: r }: { row: ControlRow }) {
  return (
    <TableCell>
      {statusText(r.status)} {r.late && <Badge tone="warn">{r.lateMinutes ? `late ${r.lateMinutes} min` : 'late'}</Badge>}{' '}
      {r.earlyDeparture && <Badge tone="warn">{r.earlyDepartureMinutes ? `left ${r.earlyDepartureMinutes} min early` : 'left early'}</Badge>}{' '}
      {!!r.overtimeCandidateMinutes && <Badge>{`overtime candidate ${r.overtimeCandidateMinutes} min`}</Badge>} {r.amended && <Badge>amended</Badge>} {r.payrollLocked && <Badge tone="warn">payroll locked</Badge>}
      {r.exceptionCode && <Hint as="span"> {r.exceptionCode}</Hint>}
    </TableCell>
  );
}

/** GET /v1/attendance/late-punches (attendance/late-punches.ts listLatePunches). */
interface LatePunch {
  id: string;
  employeeCode: string;
  employeeName: string;
  workDate: string;
  occurredAt: string;
  direction: string;
  sourceKind: string;
  storedAt: string;
  payrollPeriodCode: string;
  version: number;
}

function ResolveLatePunch({ punch, onResolved }: { punch: LatePunch; onResolved: () => void }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const resolve = useMutation({
    mutationFn: () => api(`/v1/attendance/late-punches/${punch.id}/resolve`, { body: { expectedVersion: punch.version, reason: reason.trim() } }),
    onSuccess: onResolved,
  });
  const name = `${punch.employeeCode} on ${formatDate(punch.workDate)}`;
  return (
    <RowActionsCell expanded={open}>
      <RowActions>
        <Button type="button" variant="outline" size="sm" aria-label={`Resolve ${name}`} aria-expanded={open} onClick={() => setOpen(!open)}>
          Resolve
        </Button>
      </RowActions>
      {open && (
        <FormGrid
          className={BELOW_BUTTONS}
          aria-label={`Resolve ${name}`}
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            resolve.mutate();
          }}
        >
          <FormField className="col-span-full">
            How it was handled in the open period
            <Input required maxLength={1000} value={reason} onChange={(e) => setReason(e.target.value)} />
          </FormField>
          <Button type="submit" disabled={resolve.isPending || !reason.trim()}>
            Confirm
          </Button>
          <ErrorNote error={resolve.error} />
        </FormGrid>
      )}
    </RowActionsCell>
  );
}

/**
 * BR-037 "Late punches enter approved open-period amendment processing" (decided under owner delegation, 6 Nov 2026, docs/03 I-96
 * item 2): punches stored after a processed payroll used their day. Processing leaves the day as the payroll used it and queues
 * the punch here; each is resolved in the open period with a reason. Nothing here changes the locked day.
 */
function LatePunches() {
  const qc = useQueryClient();
  const [page, setPage] = useState(1);
  const list = useQuery({
    queryKey: ['attendance-late-punches', page],
    queryFn: () => api<{ items: LatePunch[]; total: number; page: number; pageSize: number }>(`/v1/attendance/late-punches?state=OPEN&${pageParams(page)}`),
  });
  const refresh = () => void qc.invalidateQueries({ queryKey: ['attendance-late-punches'] });
  return (
    <Section title="Late punches on payroll-locked days">
      <Hint>A processed payroll used these days before these punches were stored, so the days stay as they were paid. Handle each in the open period, then resolve it saying how.</Hint>
      <ErrorNote error={list.error} />
      {list.isSuccess && list.data.total === 0 && <Empty>No late punch is waiting.</Empty>}
      {list.isSuccess && list.data.items.length > 0 && (
        <>
          <Table aria-label="Late punches on payroll-locked days">
            <TableHeader>
              <TableRow>
                <TableHead scope="col">Date</TableHead>
                <TableHead scope="col">Employee</TableHead>
                <TableHead scope="col">Punch</TableHead>
                <TableHead scope="col">Stored</TableHead>
                <TableHead scope="col">Used by payroll</TableHead>
                <TableHead scope="col">
                  <span className="sr-only">Actions</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {list.data.items.map((p) => (
                <TableRow key={p.id}>
                  <TableCell>{formatDate(p.workDate)}</TableCell>
                  <TableCell>{`${p.employeeName} (${p.employeeCode})`}</TableCell>
                  <TableCell>{`${p.direction === 'IN' ? 'In' : 'Out'} at ${formatInstant(p.occurredAt)}, ${p.sourceKind === 'BIOMETRIC_API' ? 'biometric device' : 'manual import'}`}</TableCell>
                  <TableCell>{formatInstant(p.storedAt)}</TableCell>
                  <TableCell>{`Period ${p.payrollPeriodCode}`}</TableCell>
                  <ResolveLatePunch key={p.version} punch={p} onResolved={refresh} />
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <Pager page={list.data.page} pageSize={LIST_PAGE_SIZE} total={list.data.total} onPage={setPage} label="Late punch pages" noun="late punch" plural="late punches" />
        </>
      )}
    </Section>
  );
}

/** A queued processing run: its live status, and the attendance list below reloaded once it has completed. */
function ProcessingJob({ jobId }: { jobId: string }) {
  const qc = useQueryClient();
  // BulkJobStatus below asks about the job while it runs; this reads the same answers.
  const job = useBulkJob(jobId, { poll: false });
  const completed = job.isSuccess && job.data.state === 'COMPLETED';
  useEffect(() => {
    if (completed) void qc.invalidateQueries({ queryKey: ['attendance-control'] });
  }, [completed, qc]);
  return <BulkJobStatus jobId={jobId} />;
}

/**
 * FR-022 "Run Eod": processing of one work date over the role's scope, under the processing duty. Each request is a new run with
 * its own idempotency key, so a second press after the first has answered runs the date again; with unchanged inputs that run
 * changes nothing (its records count as unchanged).
 */
function ProcessDate() {
  const [workDate, setWorkDate] = useState('');
  const [jobId, setJobId] = useState<string | null>(null);
  const process = useMutation({
    mutationFn: (day: string) => api<{ jobId: string }>('/v1/attendance/processing', { body: { workDate: day, idempotencyKey: idempotencyKey('attendance-process') } }),
    onSuccess: (job) => setJobId(job.jobId),
  });
  return (
    <Section title="Process attendance for a date">
      <FormGrid
        aria-label="Process attendance for a date"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          if (workDate) process.mutate(workDate);
        }}
      >
        <FormField>
          Work date
          <Input type="date" required value={workDate} onChange={(e) => setWorkDate(e.target.value)} />
        </FormField>
        <Button type="submit" disabled={!workDate || process.isPending}>
          Process attendance
        </Button>
      </FormGrid>
      <Hint>
        Evaluates the date for every employee in your scope, in the background. Amended days and days a processed payroll used stay as they are. Processing the same date again with nothing changed gives the same result.
      </Hint>
      <ErrorNote error={process.error} />
      {jobId && <ProcessingJob key={jobId} jobId={jobId} />}
    </Section>
  );
}

export function AttendanceControlPage() {
  const { can } = useSession();
  const qc = useQueryClient();
  const [filters, setFilters] = useState(noFilters);
  const [page, setPage] = useState(1);
  const [openId, setOpenId] = useState<string | null>(null);
  const set = (key: keyof Filters, value: string) => {
    setFilters({ ...filters, [key]: value });
    setPage(1);
  };
  const active = activeFilters(filters);
  const ready = !!filters.from && !!filters.to;
  const params = new URLSearchParams(Object.entries(active).map(([k, v]) => [k, String(v)])).toString();
  const list = useQuery({
    queryKey: ['attendance-control', params, page],
    enabled: ready,
    queryFn: () => api<{ items: ControlRow[]; total: number; page: number; pageSize: number }>(`/v1/attendance/records?${params}&${pageParams(page)}`),
  });
  const departments = useQuery({ queryKey: ['control-departments'], queryFn: () => api<{ items: MasterOption[] }>('/v1/org/departments'), enabled: can('org_master.read.operational') });
  const locations = useQuery({ queryKey: ['control-locations'], queryFn: () => api<{ items: MasterOption[] }>('/v1/org/locations'), enabled: can('org_master.read.operational') });
  const shifts = useQuery({ queryKey: ['control-shifts'], queryFn: () => api<{ items: MasterOption[] }>('/v1/shifts'), enabled: can('shift.read.operational') });
  const opened = list.data?.items.find((r) => r.id === openId);
  const refresh = () => void qc.invalidateQueries({ queryKey: ['attendance-control'] });
  return (
    <>
      {can(PROCESS) && <ProcessDate />}
      <Section title="Attendance control">
        <FilterBar asChild>
          <form onSubmit={keepOnPage}>
            <FormField>
              From
              <Input type="date" required value={filters.from} onChange={(e) => set('from', e.target.value)} />
            </FormField>
            <FormField>
              To
              <Input type="date" required value={filters.to} onChange={(e) => set('to', e.target.value)} />
            </FormField>
            <FormField>
              Employee or code
              <Input maxLength={100} value={filters.search} onChange={(e) => set('search', e.target.value)} />
            </FormField>
            <FormField>
              Status
              <NativeSelect value={filters.status} onChange={(e) => set('status', e.target.value)}>
                <option value="">All</option>
                {STATUSES.map((s) => (
                  <option key={s} value={s}>
                    {statusText(s)}
                  </option>
                ))}
              </NativeSelect>
            </FormField>
            {departments.data && <MasterFilter label="Department" value={filters.departmentId} items={departments.data.items} onChange={(v) => set('departmentId', v)} />}
            {locations.data && <MasterFilter label="Location" value={filters.locationId} items={locations.data.items} onChange={(v) => set('locationId', v)} />}
            {shifts.data && <MasterFilter label="Shift" value={filters.shiftId} items={shifts.data.items} onChange={(v) => set('shiftId', v)} />}
            <FormField>
              Entity (minutes of)
              <NativeSelect value={filters.minuteField} onChange={(e) => set('minuteField', e.target.value)}>
                <option value="">Any</option>
                <option value="WORKED">Worked</option>
                <option value="SCHEDULED">Scheduled</option>
                <option value="SHORTFALL">Short of scheduled</option>
                <option value="LATE">Late</option>
                <option value="EARLY_DEPARTURE">Early departure</option>
                <option value="OVERTIME_CANDIDATE">Overtime candidate</option>
              </NativeSelect>
            </FormField>
            <FormField>
              Compared
              <NativeSelect value={filters.minuteOp} onChange={(e) => set('minuteOp', e.target.value)}>
                <option value="">—</option>
                <option value="LT">less than</option>
                <option value="LTE">at most</option>
                <option value="EQ">exactly</option>
                <option value="GTE">at least</option>
                <option value="GT">more than</option>
              </NativeSelect>
            </FormField>
            <FormField>
              Number of minutes
              <Input inputMode="numeric" pattern="\d{1,6}" value={filters.minuteValue} onChange={(e) => set('minuteValue', e.target.value)} />
            </FormField>
          </form>
        </FilterBar>
        <Hint>
          Organisation and working organisation: the company you are acting for. Late minutes count from the shift start on a late day, early-departure minutes up to the shift end; overtime candidates are proposals for a manager’s decision, never pay.
        </Hint>
        {!ready && <Hint>Choose a period to list attendance.</Hint>}
        <ErrorNote error={list.error} />
        {list.isSuccess && list.data.total === 0 && <Empty>No attendance matches these filters.</Empty>}
        {list.isSuccess && list.data.items.length > 0 && (
          <>
            <StatusNote tone="info" role="status">{`${list.data.total} ${list.data.total === 1 ? 'day' : 'days'}`}</StatusNote>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead scope="col">Date</TableHead>
                  <TableHead scope="col">Employee</TableHead>
                  <TableHead scope="col">Department</TableHead>
                  <TableHead scope="col">Location</TableHead>
                  <TableHead scope="col">Shift</TableHead>
                  <TableHead scope="col">Status</TableHead>
                  <TableHead scope="col">Minutes</TableHead>
                  <TableHead scope="col">Policy</TableHead>
                  <TableHead scope="col">
                    <span className="sr-only">Actions</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {list.data.items.map((r) => (
                  <TableRow key={r.id}>
                    <TableCell>{formatDate(r.workDate)}</TableCell>
                    <TableCell>{`${r.employeeName} (${r.employeeCode})`}</TableCell>
                    <TableCell>{r.departmentCode ?? '—'}</TableCell>
                    <TableCell>{r.locationCode ?? '—'}</TableCell>
                    <TableCell>{r.shiftCode ?? '—'}</TableCell>
                    <StatusCell row={r} />
                    <TableCell>{`${r.workedMinutes} of ${r.scheduledNetMinutes}`}</TableCell>
                    <TableCell>{`${r.policyCode} revision ${r.policyRevision}`}</TableCell>
                    <RowActionsCell>
                      <RowActions>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          aria-label={`Open ${r.employeeCode}`}
                          aria-expanded={openId === r.id}
                          onClick={() => setOpenId(openId === r.id ? null : r.id)}
                        >
                          Open
                        </Button>
                      </RowActions>
                    </RowActionsCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            <Pager page={list.data.page} pageSize={LIST_PAGE_SIZE} total={list.data.total} onPage={setPage} label="Attendance pages" noun="day" />
          </>
        )}
        {ready && can('attendance.export.operational') && <ReportExport reportCode="ATTENDANCE_REGISTER" label="Export this list" filters={active} />}
      </Section>
      {opened && <DayPanel key={opened.id} row={opened} onChanged={refresh} />}
      {can(AMEND) && <LatePunches />}
    </>
  );
}
