// Tax adjustments (FR-036 "a tax adjustment has a reason and audit trail"; I-93): an amount added to (positive) or taken from (negative)
// an employee's tax for the year, always with its reason. Someone other than its proposer approves or rejects it (a rejection with a
// reason); only an approved adjustment changes the TDS. The year's list, with reasons and decisions, is the adjustment register.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { FormField, FormGrid } from '@/components/form-field';
import { Hint } from '@/components/hint';
import { RowActions, RowActionsCell } from '@/components/row-actions';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { api } from '../../api';
import { useSession } from '../../session';
import { Empty, ErrorNote, Section, StateBadge } from '../../ui';
import { amount, TAX_ADJUST, TAX_APPROVE } from './shared';

interface TaxAdjustment {
  id: string;
  employeeCode: string;
  employeeName: string;
  amount: string;
  reason: string;
  state: string;
  decisionReason: string | null;
  version: number;
  /** Proposed by the signed-in user, so someone else decides it. */
  yours: boolean;
}

type Decision = { a: TaxAdjustment; decision: 'APPROVE' | 'REJECT'; reason?: string };

export function TaxAdjustments({ year }: { year: string }) {
  const { can } = useSession();
  const qc = useQueryClient();
  const blank = { employeeCode: '', amount: '', reason: '' };
  const [form, setForm] = useState(blank);
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const list = useQuery({
    queryKey: ['payroll-extras', 'tax-adjustments', year],
    queryFn: () => api<{ items: TaxAdjustment[] }>(`/v1/payroll-extras/tax-adjustments?fiscalYear=${encodeURIComponent(year)}`),
  });
  const refresh = () => void qc.invalidateQueries({ queryKey: ['payroll-extras'] });
  const propose = useMutation({
    mutationFn: () => api<TaxAdjustment>('/v1/payroll-extras/tax-adjustments', { body: { ...form, fiscalYear: year } }),
    onSuccess: () => {
      setForm(blank);
      refresh();
    },
  });
  const decide = useMutation({
    mutationFn: ({ a, decision, reason }: Decision) =>
      api<TaxAdjustment>(`/v1/payroll-extras/tax-adjustments/${a.id}/decision`, { body: { decision, expectedVersion: a.version, ...(reason ? { reason } : {}) } }),
    onSuccess: refresh,
  });
  const reject = (a: TaxAdjustment) => {
    const reason = window.prompt('Why is this adjustment rejected?');
    if (reason?.trim()) decide.mutate({ a, decision: 'REJECT', reason: reason.trim() });
  };
  const approver = can(TAX_APPROVE);
  const items = list.data?.items ?? [];
  return (
    <>
      <Section title="Tax adjustments">
        <Hint>A positive amount adds to the employee’s tax for the year, a negative one takes it off. Only an approved adjustment changes the TDS.</Hint>
        <ErrorNote error={list.error} />
        {list.data && items.length === 0 && <Empty>No tax adjustment is recorded for {year}.</Empty>}
        {items.length > 0 && (
          <Table aria-label="Tax adjustments">
            <TableHeader>
              <TableRow>
                <TableHead scope="col">Employee</TableHead>
                <TableHead scope="col">Amount</TableHead>
                <TableHead scope="col">Reason</TableHead>
                <TableHead scope="col">State</TableHead>
                {approver && <TableHead scope="col">Action</TableHead>}
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((a) => (
                <TableRow key={a.id}>
                  <TableCell>
                    {a.employeeName} ({a.employeeCode})
                  </TableCell>
                  <TableCell>{amount(a.amount)}</TableCell>
                  <TableCell>{a.reason}</TableCell>
                  <TableCell>
                    <StateBadge state={a.state} />
                    {a.decisionReason && ` ${a.decisionReason}`}
                  </TableCell>
                  {approver && (
                    <RowActionsCell>
                      {a.state === 'PROPOSED' && a.yours && <span>Proposed by you: someone else decides it.</span>}
                      {a.state === 'PROPOSED' && !a.yours && (
                        <RowActions>
                          <Button type="button" size="sm" disabled={decide.isPending} onClick={() => decide.mutate({ a, decision: 'APPROVE' })}>
                            Approve
                          </Button>
                          <Button type="button" variant="danger" size="sm" disabled={decide.isPending} onClick={() => reject(a)}>
                            Reject
                          </Button>
                        </RowActions>
                      )}
                    </RowActionsCell>
                  )}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        <ErrorNote error={decide.error} />
      </Section>
      {can(TAX_ADJUST) && (
        <Section title="Propose a tax adjustment">
          <FormGrid
            aria-label="Propose a tax adjustment"
            onSubmit={(e: FormEvent) => {
              e.preventDefault();
              if (!propose.isPending) propose.mutate();
            }}
          >
            <FormField>
              Employee code
              <Input value={form.employeeCode} onChange={set('employeeCode')} required maxLength={40} />
            </FormField>
            <FormField>
              Amount for {year}
              <Input value={form.amount} onChange={set('amount')} required inputMode="decimal" />
            </FormField>
            <FormField>
              Reason
              <Input value={form.reason} onChange={set('reason')} required maxLength={500} />
            </FormField>
            <Button type="submit" disabled={propose.isPending}>
              Propose adjustment
            </Button>
          </FormGrid>
          <ErrorNote error={propose.error} />
        </Section>
      )}
    </>
  );
}
