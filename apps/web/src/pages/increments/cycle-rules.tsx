// FR-091 (I-95, decided under owner delegation): increment-cycle assignment rules by department, grade or location, and which
// cycle an employee follows on a date. An employee follows their own plan; without one, the active rule for their group with the
// lowest precedence number; otherwise the company-default cycle. A rule is drafted by one HR user and activated, or its end
// confirmed, by another; the server decides every refusal and this screen shows it.

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useId, useState } from 'react';
import { CardSubheading } from '@/components/card-subheading';
import { ButtonRow, FormField, FormGrid } from '@/components/form-field';
import { Hint } from '@/components/hint';
import { LoadingLine } from '@/components/loading-line';
import { RowActions, RowActionsCell, RowPanel } from '@/components/row-actions';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { api, formatDate, retryTransient } from '../../api';
import { useSession } from '../../session';
import { Badge, Empty, ErrorNote, Notice, Section } from '../../ui';
import { EmployeePicker } from './off-cycle';
import { answered, CYCLE_ACTIVATE, type Cycle, employeeLabel, FIELD_ROW, LoadProblem, type PickedEmployee, PANEL, READ_OPERATIONAL, useKeys } from './shared';

type Dimension = 'DEPARTMENT' | 'GRADE' | 'LOCATION';

const DIMENSIONS: readonly { value: Dimension; label: string }[] = [
  { value: 'DEPARTMENT', label: 'Department' },
  { value: 'GRADE', label: 'Grade' },
  { value: 'LOCATION', label: 'Location' },
];
const dimensionLabel = (d: string) => DIMENSIONS.find((x) => x.value === d)?.label ?? d;

/** The precedence numbers the server accepts (1 to 999, an input bound, not a policy). Lower numbers win. */
const PRECEDENCE = /^[1-9]\d{0,2}$/;

interface CycleRule {
  id: string;
  dimension: Dimension;
  groupId: string;
  groupCode: string;
  groupName: string;
  cycleId: string;
  cycleCode: string;
  precedence: number;
  effectiveFrom: string;
  effectiveTo: string | null;
  state: 'DRAFT' | 'ACTIVE' | 'CANCELLED';
  reason: string;
  proposedEndDate: string | null;
  endReason: string | null;
  ownDraft: boolean;
  ownEndProposal: boolean;
  version: number;
}

interface Group {
  dimension: Dimension;
  id: string;
  code: string;
  name: string;
}

interface RuleList {
  items: CycleRule[];
  groups: Group[];
}

interface Explanation {
  on: string;
  source: 'PLAN' | 'GROUP_RULE' | 'COMPANY_DEFAULT' | null;
  cycleCode: string | null;
  matchingRules: { id: string; dimension: Dimension; groupCode: string; groupName: string; cycleCode: string; precedence: number; applied: boolean }[];
}

const STATE_TONE: Record<CycleRule['state'], 'good' | 'neutral'> = { DRAFT: 'neutral', ACTIVE: 'good', CANCELLED: 'neutral' };

/** One choice per cycle code: its latest activated revision (a rule follows the code, whichever revision is in force). */
function cycleChoices(cycles: readonly Cycle[]): Cycle[] {
  const latest = new Map<string, Cycle>();
  for (const c of cycles) {
    if (!c.active) continue;
    const seen = latest.get(c.code);
    if (!seen || c.revision > seen.revision) latest.set(c.code, c);
  }
  return [...latest.values()].sort((a, b) => a.code.localeCompare(b.code));
}

export function CycleRulesSection() {
  const { can } = useSession();
  const keys = useKeys();
  const qc = useQueryClient();
  const rules = useQuery({ queryKey: keys.cycleRules, queryFn: () => api<RuleList>('/v1/increment-cycle-rules'), retry: retryTransient });
  // The same list the cycles section reads (one cache entry).
  const cycles = useQuery({ queryKey: keys.cycles, queryFn: () => api<{ items: Cycle[] }>('/v1/increment-cycles'), retry: retryTransient });
  const [ending, setEnding] = useState<CycleRule | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const reload = () => void qc.invalidateQueries({ queryKey: keys.cycleRules });
  const step = useMutation({
    mutationFn: ({ rule, action }: { rule: CycleRule; action: 'activate' | 'cancel' | 'confirm-end'; done: string }) =>
      api<CycleRule>(`/v1/increment-cycle-rules/${encodeURIComponent(rule.id)}/${action}`, { body: { expectedVersion: rule.version } }),
    onMutate: () => setDone(null),
    onSuccess: (_rule, { done: text }) => {
      setDone(text);
      reload();
    },
  });
  const data = answered(rules);
  const items = data?.items ?? [];
  const canActivate = can(CYCLE_ACTIVATE);
  const rulePhrase = (r: CycleRule) => `${dimensionLabel(r.dimension)} ${r.groupName} to ${r.cycleCode}`;

  const actions = (r: CycleRule) => {
    if (r.state === 'DRAFT') {
      return (
        <RowActions>
          {canActivate && !r.ownDraft && (
            <Button type="button" variant="outline" size="sm" disabled={step.isPending} onClick={() => step.mutate({ rule: r, action: 'activate', done: `Rule ${rulePhrase(r)} activated.` })}>
              Activate
            </Button>
          )}
          <Button type="button" variant="outline" size="sm" disabled={step.isPending} onClick={() => step.mutate({ rule: r, action: 'cancel', done: `Draft rule ${rulePhrase(r)} cancelled.` })}>
            Cancel draft
          </Button>
        </RowActions>
      );
    }
    if (r.state !== 'ACTIVE') return null;
    return (
      <RowActions>
        <Button type="button" variant="outline" size="sm" onClick={() => setEnding(r)}>
          Propose end
        </Button>
        {r.proposedEndDate && canActivate && !r.ownEndProposal && (
          <Button type="button" variant="outline" size="sm" disabled={step.isPending} onClick={() => step.mutate({ rule: r, action: 'confirm-end', done: `Rule ${rulePhrase(r)} ends on ${formatDate(r.proposedEndDate)}.` })}>
            Confirm end
          </Button>
        )}
      </RowActions>
    );
  };

  return (
    <Section title="Cycle assignment rules">
      <Hint>
        An employee follows their own plan. Without one, the active rule for their department, grade or location with the lowest precedence number applies;
        otherwise the company-default cycle. Someone other than the author activates a rule or confirms its end.
      </Hint>
      {rules.isPending && <LoadingLine>Loading rules…</LoadingLine>}
      <LoadProblem error={rules.error} forbidden="The selected role cannot manage cycle assignment rules." />
      {data && items.length === 0 && <Empty>No cycle assignment rules: every employee without a plan follows the company default.</Empty>}
      {items.length > 0 && (
        <Table aria-label="Cycle assignment rules">
          <TableHeader>
            <TableRow>
              <TableHead scope="col">Group</TableHead>
              <TableHead scope="col">Cycle</TableHead>
              <TableHead scope="col">Precedence</TableHead>
              <TableHead scope="col">From</TableHead>
              <TableHead scope="col">Until</TableHead>
              <TableHead scope="col">Status</TableHead>
              <TableHead scope="col">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {items.map((r) => (
              <TableRow key={r.id}>
                <TableCell>
                  {dimensionLabel(r.dimension)}: {r.groupName} ({r.groupCode})
                </TableCell>
                <TableCell>{r.cycleCode}</TableCell>
                <TableCell>{r.precedence}</TableCell>
                <TableCell>{formatDate(r.effectiveFrom)}</TableCell>
                <TableCell>
                  {formatDate(r.effectiveTo)}
                  {r.proposedEndDate && <Hint as="span"> (end proposed for {formatDate(r.proposedEndDate)})</Hint>}
                </TableCell>
                <TableCell>
                  <Badge tone={STATE_TONE[r.state]}>{r.state.toLowerCase()}</Badge>
                </TableCell>
                <RowActionsCell expanded={ending?.id === r.id}>
                  {actions(r)}
                  {ending?.id === r.id && (
                    <EndForm
                      rule={r}
                      onCancel={() => setEnding(null)}
                      onSent={() => {
                        setEnding(null);
                        setDone(`End of rule ${rulePhrase(r)} proposed; someone else confirms it.`);
                        reload();
                      }}
                    />
                  )}
                </RowActionsCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      {done && <Notice notice={{ text: done, ok: true }} />}
      <ErrorNote error={step.error} />
      {data && <DraftRuleForm groups={data.groups} cycles={cycleChoices(answered(cycles)?.items ?? [])} onDrafted={reload} />}
      {can(READ_OPERATIONAL) && <CycleExplanation />}
    </Section>
  );
}

const EMPTY_RULE = { dimension: 'DEPARTMENT' as Dimension, groupId: '', cycleId: '', precedence: '', effectiveFrom: '', effectiveTo: '', reason: '' };

function DraftRuleForm({ groups, cycles, onDrafted }: { groups: readonly Group[]; cycles: readonly Cycle[]; onDrafted: () => void }) {
  const titleId = useId();
  const [form, setForm] = useState(EMPTY_RULE);
  const [problem, setProblem] = useState<string | null>(null);
  const [drafted, setDrafted] = useState(false);
  const draft = useMutation({
    mutationFn: (body: Record<string, unknown>) => api<CycleRule>('/v1/increment-cycle-rules', { body }),
    onMutate: () => setDrafted(false),
    onSuccess: () => {
      setDrafted(true);
      setForm(EMPTY_RULE);
      onDrafted();
    },
  });
  const choices = groups.filter((g) => g.dimension === form.dimension);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const reason = form.reason.trim();
    const missing =
      (form.groupId === '' ? `Choose the ${dimensionLabel(form.dimension).toLowerCase()}.` : null) ??
      (form.cycleId === '' ? 'Choose the cycle.' : null) ??
      (!PRECEDENCE.test(form.precedence) ? 'Enter the precedence as a whole number from 1 to 999; lower numbers win.' : null) ??
      (form.effectiveFrom === '' ? 'Enter the date the rule starts.' : null) ??
      (reason === '' ? 'Enter a reason.' : null);
    setProblem(missing);
    if (missing !== null) {
      draft.reset();
      return;
    }
    draft.mutate({
      dimension: form.dimension,
      groupId: form.groupId,
      cycleId: form.cycleId,
      precedence: Number(form.precedence),
      effectiveFrom: form.effectiveFrom,
      ...(form.effectiveTo === '' ? {} : { effectiveTo: form.effectiveTo }),
      reason,
    });
  };

  return (
    <div className={PANEL}>
      <CardSubheading id={titleId}>Draft a rule</CardSubheading>
      <FormGrid aria-labelledby={titleId} onSubmit={submit}>
        <FormField>
          Group type
          <NativeSelect value={form.dimension} onChange={(e) => setForm({ ...form, dimension: e.target.value as Dimension, groupId: '' })}>
            {DIMENSIONS.map((d) => (
              <option key={d.value} value={d.value}>
                {d.label}
              </option>
            ))}
          </NativeSelect>
        </FormField>
        <FormField>
          {dimensionLabel(form.dimension)}
          <NativeSelect value={form.groupId} onChange={(e) => setForm({ ...form, groupId: e.target.value })}>
            <option value="">Choose…</option>
            {choices.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name} ({g.code})
              </option>
            ))}
          </NativeSelect>
        </FormField>
        <FormField>
          Cycle
          <NativeSelect value={form.cycleId} onChange={(e) => setForm({ ...form, cycleId: e.target.value })}>
            <option value="">Choose…</option>
            {cycles.map((c) => (
              <option key={c.id} value={c.id}>
                {c.code}
              </option>
            ))}
          </NativeSelect>
        </FormField>
        <FormField>
          Precedence
          <Input inputMode="numeric" autoComplete="off" value={form.precedence} onChange={(e) => setForm({ ...form, precedence: e.target.value })} />
        </FormField>
        <FormField>
          Starts on
          <Input type="date" value={form.effectiveFrom} onChange={(e) => setForm({ ...form, effectiveFrom: e.target.value })} />
        </FormField>
        <FormField>
          Ends on (optional)
          <Input type="date" value={form.effectiveTo} onChange={(e) => setForm({ ...form, effectiveTo: e.target.value })} />
        </FormField>
        <FormField className="col-span-full">
          Reason (required)
          <Textarea maxLength={1000} rows={2} value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} />
        </FormField>
        {problem && <Notice notice={{ text: problem, ok: false }} />}
        <ButtonRow className="col-span-full">
          <Button type="submit" disabled={draft.isPending}>
            Draft rule
          </Button>
        </ButtonRow>
      </FormGrid>
      {drafted && <Notice notice={{ text: 'Rule drafted. It applies once someone else activates it.', ok: true }} />}
      <ErrorNote error={draft.error} />
    </div>
  );
}

/** Proposes the first day an active rule no longer applies; another user confirms it. */
function EndForm({ rule, onSent, onCancel }: { rule: CycleRule; onSent: () => void; onCancel: () => void }) {
  const [form, setForm] = useState({ effectiveTo: '', reason: '' });
  const [problem, setProblem] = useState<string | null>(null);
  const propose = useMutation({
    mutationFn: (body: { effectiveTo: string; reason: string; expectedVersion: number }) => api<CycleRule>(`/v1/increment-cycle-rules/${encodeURIComponent(rule.id)}/end`, { body }),
    onSuccess: onSent,
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const reason = form.reason.trim();
    const missing = (form.effectiveTo === '' ? 'Enter the first day the rule no longer applies.' : null) ?? (reason === '' ? 'Enter a reason.' : null);
    setProblem(missing);
    if (missing !== null) {
      propose.reset();
      return;
    }
    propose.mutate({ effectiveTo: form.effectiveTo, reason, expectedVersion: rule.version });
  };
  return (
    <RowPanel asChild>
      <FormGrid aria-label={`End the rule for ${rule.groupName}`} onSubmit={submit}>
        <FormField>
          No longer applies from
          <Input type="date" value={form.effectiveTo} onChange={(e) => setForm({ ...form, effectiveTo: e.target.value })} />
        </FormField>
        <FormField className="col-span-full">
          Reason for ending (required)
          <Textarea maxLength={1000} rows={2} value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} />
        </FormField>
        {problem && <Notice notice={{ text: problem, ok: false }} />}
        <ButtonRow className="col-span-full">
          <Button type="submit" disabled={propose.isPending}>
            Propose end
          </Button>
          <Button type="button" variant="outline" onClick={onCancel}>
            Keep the rule
          </Button>
        </ButtonRow>
        <ErrorNote error={propose.error} />
      </FormGrid>
    </RowPanel>
  );
}

/** Why the employee follows the cycle they follow on a date, in words. */
function explanationText(result: Explanation, who: string): string {
  const day = formatDate(result.on);
  if (result.source === null || result.cycleCode === null) return `${who} follows no increment cycle on ${day}.`;
  if (result.source === 'PLAN') return `${who} follows ${result.cycleCode} on ${day}, by their own plan.`;
  if (result.source === 'COMPANY_DEFAULT') return `${who} follows ${result.cycleCode} on ${day}, the company-default cycle.`;
  const applied = result.matchingRules.find((r) => r.applied);
  const rule = applied ? ` by the rule for ${dimensionLabel(applied.dimension).toLowerCase()} ${applied.groupName} (${applied.groupCode}), precedence ${applied.precedence}` : ' by a group rule';
  return `${who} follows ${result.cycleCode} on ${day},${rule}.`;
}

/** FR-091: which cycle an employee follows on a date (blank for today), and every rule that matched them then. */
function CycleExplanation() {
  const titleId = useId();
  const keys = useKeys();
  const [employee, setEmployee] = useState<PickedEmployee | null>(null);
  const [day, setDay] = useState('');
  const [asked, setAsked] = useState<{ employee: PickedEmployee; day: string } | null>(null);
  const path = asked ? `/v1/employees/${encodeURIComponent(asked.employee.id)}/increment-cycle${asked.day ? `?${new URLSearchParams({ on: asked.day })}` : ''}` : '';
  const explanation = useQuery({
    queryKey: keys.cycleOn(asked?.employee.id ?? '', asked?.day ?? ''),
    enabled: asked !== null,
    queryFn: () => api<Explanation>(path),
    retry: retryTransient,
  });
  const result = answered(explanation);
  const notApplied = result?.matchingRules.filter((r) => !r.applied) ?? [];

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (employee) setAsked({ employee, day });
  };

  return (
    <div className={PANEL}>
      <CardSubheading id={titleId}>Which cycle does an employee follow?</CardSubheading>
      <EmployeePicker
        label="Find employee to explain their cycle"
        selected={employee}
        onSelect={(e) => {
          setEmployee(e);
          setAsked(null);
        }}
      />
      {employee && (
        <form className={FIELD_ROW} aria-labelledby={titleId} onSubmit={submit}>
          <FormField className="w-auto">
            On date (blank for today)
            <Input type="date" value={day} onChange={(e) => setDay(e.target.value)} />
          </FormField>
          <Button type="submit">Explain</Button>
        </form>
      )}
      {explanation.isFetching && <LoadingLine>Finding the cycle…</LoadingLine>}
      <LoadProblem error={explanation.error} forbidden="The selected role cannot read this employee's increment plan." />
      {result && asked && <Notice notice={{ text: explanationText(result, employeeLabel(asked.employee)), ok: true }} />}
      {notApplied.length > 0 && (
        <Hint>
          Also matching, not applied:{' '}
          {notApplied.map((r) => `${dimensionLabel(r.dimension).toLowerCase()} ${r.groupName} to ${r.cycleCode} (precedence ${r.precedence})`).join('; ')}.
        </Hint>
      )}
    </div>
  );
}
