import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ButtonRow, FilterBar, FormField, FormGrid } from '@/components/form-field';
import { Hint } from '@/components/hint';
import { RowActions, RowActionsCell } from '@/components/row-actions';
import { StatusNote } from '@/components/status-note';
import { Button } from '@/components/ui/button';
import { FieldDescription } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { api, formatDate } from '../api';
import { placeFact, type ProfileFact, ProfileHeader, profileSubtitle } from '../profile-header';
import { type BarSection, SectionBar } from '../section-bar';
import { useSession } from '../session';
import { Empty, ErrorNote, Section, StateBadge } from '../ui';
import { canRaiseAgain, followedRequests, OwnRecordElsewhere, ownRecordInScope, ownRecordNotFound, RaiseAgainNote, RaisedAgainHint } from './requests';

// ---------------------------------------------------------------------------------------------------------
// Employee portal (FR-059): own record, reviewed change requests, attendance corrections and app links.
// Nothing here changes a record directly; every change waits for an authorised reviewer.
// ---------------------------------------------------------------------------------------------------------

// Layout pieces of these screens, as utility classes (shadcn/ui move, 20 Nov 2026).
/** A field and its button side by side, their bottoms lined up, wrapping on a narrow screen (the old `form.inline`). */
const FIELD_ROW = 'flex flex-wrap items-end gap-x-4 gap-y-3';
/** A correction form opened in a day's row or under a request: its controls side by side, set a little apart from the row. */
const CELL_FORM = 'mt-[0.4rem] flex flex-wrap items-end gap-x-4 gap-y-3';
/** A date in the attendance list stays on one line ("3 Nov 2026", not "3 Nov" over "2026"). */
const DATE_CELL = 'whitespace-nowrap';

interface OwnRecord {
  employeeCode: string;
  displayName: string;
  workEmail: string | null;
  /** DF16 work phone extension (I-89 item 5): operational data, absent from an answer that does not carry it. */
  workPhoneExtension?: string | null;
  joiningDate: string;
  status: string;
  assignment?: { departmentName?: string; locationName?: string; designationName?: string } | null;
  /** In the same answer when the server sends them; the header card shows them, nothing else does. */
  employmentType?: string;
  manager?: { displayName: string } | null;
}

/** The words of an employment type code: FIXED_TERM reads "Fixed term". */
const typeWords = (code: string | undefined) => (code ? code.charAt(0) + code.slice(1).replace(/_/g, ' ').toLowerCase() : null);

/** The header card's facts: only what the record answered. */
function ownFacts(r: OwnRecord): ProfileFact[] {
  return [
    ...placeFact(r.assignment?.departmentName, r.assignment?.locationName),
    { icon: 'calendar', text: `Joined ${formatDate(r.joiningDate)}`, title: 'Date joined' },
    ...(r.manager?.displayName ? [{ icon: 'users' as const, text: `Reports to ${r.manager.displayName}`, title: 'Reporting manager' }] : []),
  ];
}
interface ProfileChange {
  id: string;
  /** null asks to clear the value; only the work phone extension can be cleared (I-100). */
  requested: { displayName?: string; workEmail?: string; workPhoneExtension?: string | null };
  state: string;
  submittedAt: string;
  predecessorRequestId?: string | null;
}
interface Link {
  id: string;
  appAccountRef: string;
  state: string;
  requestedAt: string;
}

const LABEL: Record<string, string> = { displayName: 'Display name', workEmail: 'Work email', workPhoneExtension: 'Work phone extension' };
/** How a request to clear a value (null) reads in the list of requests. */
const CLEARED_WORDS = 'none (remove it)';

/** DF16 work phone extension (0240): digits only, 1 to 8 of them; the server refuses anything else (INVALID_WORK_PHONE_EXTENSION). */
const EXTENSION_MAX_DIGITS = 8;
const EXTENSION_DIGITS_PATTERN = `[0-9]{1,${EXTENSION_MAX_DIGITS}}`;

export function MyProfilePage() {
  const { me, can } = useSession();
  const qc = useQueryClient();
  const employeeId = me?.employeeId;
  // As on the Leave page: a team or assigned scope leaves the own record out, so nothing of it is asked for there.
  const own = !!employeeId && ownRecordInScope(me?.scopeKind);
  const record = useQuery({ queryKey: ['me-record', employeeId], enabled: own, queryFn: () => api<OwnRecord>(`/v1/employees/${employeeId}`) });
  const changes = useQuery({
    queryKey: ['me-profile-changes', employeeId],
    enabled: own && can('profile_change.read.operational'),
    queryFn: () => api<{ items: ProfileChange[] }>(`/v1/employees/${employeeId}/profile-changes`),
  });
  const links = useQuery({
    queryKey: ['me-links', employeeId],
    enabled: own && can('mobile_link.read.operational'),
    queryFn: () => api<{ items: Link[] }>(`/v1/employees/${employeeId}/mobile-links`),
  });
  const [form, setForm] = useState({ displayName: '', workEmail: '' });
  /**
   * The work phone extension typed, or null while untouched: the field then shows the record's value. Unlike the other fields
   * it starts filled in, so that emptying it can ask to clear the extension (I-100).
   */
  const [extension, setExtension] = useState<string | null>(null);
  const [raisingAgain, setRaisingAgain] = useState<string | null>(null);
  const [appRef, setAppRef] = useState('');
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['me-profile-changes'] });
    void qc.invalidateQueries({ queryKey: ['me-links'] });
  };
  // Offered only when the own record answers with it: it is operational data, and nothing is asked unseen.
  const recordExtension = record.data?.workPhoneExtension;
  const extensionOffered = recordExtension !== undefined;
  const extensionShown = extension ?? recordExtension ?? '';
  /** The extension part of the request: only a value that differs from the record; an emptied field asks to clear it (null). */
  const extensionChange = (): { workPhoneExtension?: string | null } => {
    const typed = extensionShown.trim();
    if (!extensionOffered || typed === (recordExtension ?? '')) return {};
    return { workPhoneExtension: typed === '' ? null : typed };
  };
  const asksSomething = form.displayName.trim() !== '' || form.workEmail.trim() !== '' || extensionChange().workPhoneExtension !== undefined;
  const request = useMutation({
    mutationFn: () =>
      api('/v1/me/profile-changes', {
        body: {
          ...(form.displayName.trim() ? { displayName: form.displayName.trim() } : {}),
          ...(form.workEmail.trim() ? { workEmail: form.workEmail.trim() } : {}),
          ...extensionChange(),
          ...(raisingAgain ? { predecessorRequestId: raisingAgain } : {}),
        },
      }),
    onSuccess: () => {
      setForm({ displayName: '', workEmail: '' });
      setExtension(null);
      setRaisingAgain(null);
      refresh();
    },
  });
  const withdraw = useMutation({ mutationFn: (id: string) => api(`/v1/profile-changes/${id}/withdraw`, { method: 'POST' }), onSuccess: refresh });
  const link = useMutation({
    mutationFn: () => api('/v1/mobile-links', { body: { appAccountRef: appRef.trim() } }),
    onSuccess: () => {
      setAppRef('');
      refresh();
    },
  });

  if (!employeeId) return <Empty>No employee record is linked to this account.</Empty>;
  if (!own || ownRecordNotFound(record.error)) {
    return <OwnRecordElsewhere title="My record" notice="Your own record is not in this role’s scope." then="to see it or ask for a change" />;
  }
  const r = record.data;
  // The bar names the sections shown, under the same duties and answers that show them.
  const sections: BarSection[] = [
    { key: 'record', label: 'My record', heading: 'My record' },
    ...(can('profile_change.submit.operational') ? [{ key: 'ask', label: 'Ask for a change', heading: 'Ask for a change' }] : []),
    ...(changes.data ? [{ key: 'requests', label: 'Change requests', heading: 'My change requests' }] : []),
    ...(links.data ? [{ key: 'mobile', label: 'Mobile app', heading: 'Mobile app' }] : []),
  ];
  return (
    <>
      {/* The card and the bar come with the record, together, so neither moves the other once it is read. */}
      {r && (
        <>
          <ProfileHeader name={r.displayName} subtitle={profileSubtitle(r.employeeCode, r.assignment?.designationName, typeWords(r.employmentType))} status={r.status} facts={ownFacts(r)} />
          <SectionBar sections={sections} />
        </>
      )}
      <Section title="My record">
        {r && (
          <dl className="kv">
            <div>
              <dt>Employee code</dt>
              <dd>{r.employeeCode}</dd>
            </div>
            <div>
              <dt>Name</dt>
              <dd>{r.displayName}</dd>
            </div>
            <div>
              <dt>Work email</dt>
              <dd>{r.workEmail ?? '—'}</dd>
            </div>
            {r.workPhoneExtension !== undefined && (
              <div>
                <dt>Work phone extension</dt>
                <dd>{r.workPhoneExtension ?? '—'}</dd>
              </div>
            )}
            <div>
              <dt>Joined</dt>
              <dd>{formatDate(r.joiningDate)}</dd>
            </div>
            <div>
              <dt>Status</dt>
              <dd>
                <StateBadge state={r.status} />
              </dd>
            </div>
            <div>
              <dt>Department</dt>
              <dd>{r.assignment?.departmentName ?? '—'}</dd>
            </div>
          </dl>
        )}
        <ErrorNote error={record.error} />
      </Section>

      {can('profile_change.submit.operational') && (
        <Section title="Ask for a change">
          {raisingAgain && <RaiseAgainNote onCancel={() => setRaisingAgain(null)} />}
          <FormGrid
            onSubmit={(e) => {
              e.preventDefault();
              request.mutate();
            }}
          >
            <FormField>
              New display name
              <Input maxLength={200} value={form.displayName} onChange={(e) => setForm({ ...form, displayName: e.target.value })} />
            </FormField>
            <FormField>
              New work email
              <Input type="email" maxLength={254} value={form.workEmail} onChange={(e) => setForm({ ...form, workEmail: e.target.value })} />
            </FormField>
            {extensionOffered && (
              <FormField hint={<FieldDescription>Digits only, up to {EXTENSION_MAX_DIGITS}. Empty the field to ask for it to be removed.</FieldDescription>}>
                Work phone extension
                <Input
                  inputMode="numeric"
                  pattern={EXTENSION_DIGITS_PATTERN}
                  maxLength={EXTENSION_MAX_DIGITS}
                  value={extensionShown}
                  onChange={(e) => setExtension(e.target.value)}
                />
              </FormField>
            )}
            <Button type="submit" disabled={request.isPending || !asksSomething}>
              Send for review
            </Button>
          </FormGrid>
          <Hint>HR reviews every change before it is applied. Other details are maintained by HR.</Hint>
          {request.isSuccess && <StatusNote tone="success">Sent for review.</StatusNote>}
          <ErrorNote error={request.error} />
        </Section>
      )}

      {changes.data && (
        <Section title="My change requests">
          {changes.data.items.length === 0 && (
            <Empty>{can('profile_change.submit.operational') ? 'No change requests yet. Use Ask for a change above if a detail is wrong.' : 'No change requests yet.'}</Empty>
          )}
          <ul className="tasks">
            {changes.data.items.map((c) => (
              <li key={c.id}>
                <div>
                  {Object.entries(c.requested)
                    .map(([k, v]) => `${LABEL[k] ?? k}: ${v ?? CLEARED_WORDS}`)
                    .join(' · ')}{' '}
                  <StateBadge state={c.state} /> <Hint as="span">{formatDate(c.submittedAt)}</Hint>
                  <RaisedAgainHint predecessorRequestId={c.predecessorRequestId} />
                </div>
                {c.state === 'SUBMITTED' && (
                  <ButtonRow>
                    <Button type="button" variant="danger" size="sm" onClick={() => withdraw.mutate(c.id)}>
                      Withdraw
                    </Button>
                  </ButtonRow>
                )}
                {canRaiseAgain(c, followedRequests(changes.data?.items ?? [])) && can('profile_change.submit.operational') && (
                  <ButtonRow>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        request.reset();
                        setForm({ displayName: c.requested.displayName ?? '', workEmail: c.requested.workEmail ?? '' });
                        // An extension not asked about stays untouched; one asked to be cleared comes back as an empty field.
                        setExtension(c.requested.workPhoneExtension === undefined ? null : (c.requested.workPhoneExtension ?? ''));
                        setRaisingAgain(c.id);
                      }}
                    >
                      Raise again
                    </Button>
                  </ButtonRow>
                )}
              </li>
            ))}
          </ul>
          <ErrorNote error={withdraw.error ?? changes.error} />
        </Section>
      )}

      {links.data && (
        <Section title="Mobile app">
          {links.data.items.length === 0 && <Empty>No app account linked.</Empty>}
          <ul className="tasks">
            {links.data.items.map((l) => (
              <li key={l.id}>
                <div>
                  <code>{l.appAccountRef}</code> <StateBadge state={l.state} /> <Hint as="span">{formatDate(l.requestedAt)}</Hint>
                </div>
              </li>
            ))}
          </ul>
          {can('mobile_link.request.operational') && (
            <form
              className={FIELD_ROW}
              onSubmit={(e) => {
                e.preventDefault();
                link.mutate();
              }}
            >
              <FormField className="w-auto">
                App account reference <Input required pattern="[A-Za-z0-9._:@\-]{3,200}" value={appRef} onChange={(e) => setAppRef(e.target.value)} />
              </FormField>
              <Button type="submit" disabled={link.isPending}>
                Request link
              </Button>
            </form>
          )}
          <Hint>A link is active only after HR approves it.</Hint>
          <ErrorNote error={link.error ?? links.error} />
        </Section>
      )}
    </>
  );
}

interface Day {
  id: string;
  workDate: string;
  status: string;
  workedMinutes: number | null;
  late: boolean;
  amended: boolean;
}
interface Correction {
  id: string;
  attendanceRecordId: string;
  workDate: string;
  currentStatus: string;
  requestedStatus: string;
  state: string;
  predecessorRequestId?: string | null;
}

const CORRECTABLE = ['PRESENT', 'HALF_DAY', 'ABSENT'];
const shiftDate = (days: number) => {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
};

function CorrectionForm({ day, predecessorRequestId, initialStatus, onDone }: { day: Pick<Day, 'id' | 'status'>; predecessorRequestId?: string; initialStatus?: string; onDone: () => void }) {
  const options = CORRECTABLE.filter((s) => s !== day.status);
  const [status, setStatus] = useState(initialStatus && options.includes(initialStatus) ? initialStatus : (options[0] ?? 'PRESENT'));
  const [reason, setReason] = useState('');
  const send = useMutation({
    mutationFn: () => api('/v1/me/attendance-corrections', { body: { attendanceRecordId: day.id, status, reason: reason.trim(), ...(predecessorRequestId ? { predecessorRequestId } : {}) } }),
    onSuccess: onDone,
  });
  return (
    <form
      className={CELL_FORM}
      onSubmit={(e) => {
        e.preventDefault();
        send.mutate();
      }}
    >
      <NativeSelect aria-label="Correct to" value={status} onChange={(e) => setStatus(e.target.value)}>
        {options.map((o) => (
          <option key={o} value={o}>
            {o.replace(/_/g, ' ').toLowerCase()}
          </option>
        ))}
      </NativeSelect>
      <Input aria-label="Reason (private)" placeholder="Reason (private)" required maxLength={1000} className="w-auto" value={reason} onChange={(e) => setReason(e.target.value)} />
      <Button type="submit" disabled={send.isPending || !reason.trim()}>
        Send
      </Button>
      <ErrorNote error={send.error} />
    </form>
  );
}

/** A correctable day's action: a correction already waiting for review, the correction form once opened, or the button to open it. */
function DayCorrection({ day, waiting, open, onOpen, onDone }: { day: Day; waiting: boolean; open: boolean; onOpen: () => void; onDone: () => void }) {
  if (waiting) return <Hint as="span">correction waiting for review</Hint>;
  if (open) return <CorrectionForm day={day} onDone={onDone} />;
  return (
    <RowActions>
      <Button type="button" variant="outline" size="sm" onClick={onOpen}>
        Request correction
      </Button>
    </RowActions>
  );
}

export function MyAttendancePage() {
  const { me, can } = useSession();
  const qc = useQueryClient();
  const employeeId = me?.employeeId;
  const [range, setRange] = useState({ from: shiftDate(-14), to: shiftDate(0) });
  const [open, setOpen] = useState<string | null>(null);
  const [raisingAgain, setRaisingAgain] = useState<string | null>(null);
  // As on the Leave page: a team or assigned scope leaves the own record out, so nothing of it is asked for there.
  const own = !!employeeId && ownRecordInScope(me?.scopeKind);
  const days = useQuery({
    queryKey: ['me-attendance', employeeId, range],
    enabled: own,
    queryFn: () => api<{ items: Day[] }>(`/v1/employees/${employeeId}/attendance?from=${range.from}&to=${range.to}`),
  });
  const corrections = useQuery({
    queryKey: ['me-corrections', employeeId],
    enabled: own,
    queryFn: () => api<{ items: Correction[] }>(`/v1/employees/${employeeId}/attendance-corrections`),
  });
  const withdraw = useMutation({
    mutationFn: (id: string) => api(`/v1/attendance-corrections/${id}/withdraw`, { method: 'POST' }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['me-corrections'] }),
  });
  const pendingFor = new Set((corrections.data?.items ?? []).filter((c) => c.state === 'SUBMITTED').map((c) => c.workDate));

  if (!employeeId) return <Empty>No employee record is linked to this account.</Empty>;
  if (!own || ownRecordNotFound(days.error) || ownRecordNotFound(corrections.error)) {
    return <OwnRecordElsewhere title="My attendance" notice="Your own attendance is not in this role’s scope." then="to see it or request a correction" />;
  }
  return (
    <>
      <Section title="My attendance">
        <FilterBar>
          <FormField>
            From <Input type="date" value={range.from} onChange={(e) => setRange({ ...range, from: e.target.value })} />
          </FormField>
          <FormField>
            To <Input type="date" value={range.to} onChange={(e) => setRange({ ...range, to: e.target.value })} />
          </FormField>
        </FilterBar>
        {/* Said before the list, so the way to correct a day is known before scanning the rows. */}
        <Hint>
          {can('attendance.request_correction.operational') ? 'To correct a day to present, half day or absent, choose Request correction on its row. ' : ''}
          Leave, holidays and outdoor duty are requested on their own pages.
        </Hint>
        {days.data?.items.length === 0 && <Empty>No attendance recorded for these dates yet.</Empty>}
        {!!days.data?.items.length && (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead scope="col">Date</TableHead>
                <TableHead scope="col">Status</TableHead>
                <TableHead scope="col">Worked</TableHead>
                <TableHead scope="col">
                  <span className="sr-only">Actions</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {days.data.items.map((d) => (
                <TableRow key={d.id}>
                  <TableCell className={DATE_CELL}>{formatDate(d.workDate)}</TableCell>
                  <TableCell>
                    <StateBadge state={d.status} /> {d.late && <Hint as="span">late</Hint>} {d.amended && <Hint as="span">amended</Hint>}
                  </TableCell>
                  <TableCell>{d.workedMinutes === null ? '—' : `${Math.floor(d.workedMinutes / 60)}h ${String(d.workedMinutes % 60).padStart(2, '0')}m`}</TableCell>
                  {/* While a correction form is open the column takes the room the form needs: one narrow cell would narrow them all. */}
                  <RowActionsCell expanded={open !== null}>
                    {can('attendance.request_correction.operational') && CORRECTABLE.includes(d.status) && (
                      <DayCorrection
                        day={d}
                        waiting={pendingFor.has(d.workDate.slice(0, 10))}
                        open={open === d.id}
                        onOpen={() => setOpen(d.id)}
                        onDone={() => {
                          setOpen(null);
                          void qc.invalidateQueries({ queryKey: ['me-corrections'] });
                        }}
                      />
                    )}
                  </RowActionsCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        <ErrorNote error={days.error} />
      </Section>

      <Section title="My correction requests">
        {corrections.data?.items.length === 0 && (
          <Empty>{can('attendance.request_correction.operational') ? 'No correction requests yet. Use Request correction on a day above.' : 'No correction requests yet.'}</Empty>
        )}
        <ul className="tasks">
          {corrections.data?.items.map((c) => (
            <li key={c.id}>
              <div>
                {formatDate(c.workDate)}: {c.currentStatus.replace(/_/g, ' ').toLowerCase()} → {c.requestedStatus.replace(/_/g, ' ').toLowerCase()} <StateBadge state={c.state} />
              </div>
              <RaisedAgainHint predecessorRequestId={c.predecessorRequestId} />
              {c.state === 'SUBMITTED' && (
                <ButtonRow>
                  <Button type="button" variant="danger" size="sm" onClick={() => withdraw.mutate(c.id)}>
                    Withdraw
                  </Button>
                </ButtonRow>
              )}
              {canRaiseAgain(c, followedRequests(corrections.data?.items ?? [])) &&
                can('attendance.request_correction.operational') &&
                (raisingAgain === c.id ? (
                  <>
                    <RaiseAgainNote onCancel={() => setRaisingAgain(null)} />
                    <CorrectionForm
                      day={{ id: c.attendanceRecordId, status: c.currentStatus }}
                      predecessorRequestId={c.id}
                      initialStatus={c.requestedStatus}
                      onDone={() => {
                        setRaisingAgain(null);
                        void qc.invalidateQueries({ queryKey: ['me-corrections'] });
                      }}
                    />
                  </>
                ) : (
                  <ButtonRow>
                    <Button type="button" variant="outline" size="sm" onClick={() => setRaisingAgain(c.id)}>
                      Raise again
                    </Button>
                  </ButtonRow>
                ))}
            </li>
          ))}
        </ul>
        <ErrorNote error={withdraw.error ?? corrections.error} />
      </Section>
    </>
  );
}
