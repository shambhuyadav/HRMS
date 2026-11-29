// The approval of uploaded perquisites and past salary (FR-031; I-93): a committed batch feeds the income tax projection only once an
// independent approver approves it. Whoever uploaded a batch never decides it: the server refuses, and the screen offers no decision on
// one's own batch. A rejection says why.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Hint } from '@/components/hint';
import { RowActions, RowActionsCell } from '@/components/row-actions';
import { Button } from '@/components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { api, formatMonth } from '../../api';
import { Empty, ErrorNote, Section, When } from '../../ui';
import { amount, plain } from './shared';

/** What each upload's batch is called on screen, by its template code. */
const BATCH_NAMES: Readonly<Record<string, string>> = { PERQUISITES_V1: 'Perquisites', PAST_SALARY_V1: 'Past salary' };

interface TaxInputBatch {
  id: string;
  template: string;
  fileName: string;
  rowCount: number;
  committedAt: string;
  state: string;
  /** Uploaded by the signed-in user, so someone else decides it. */
  yours: boolean;
}

interface TaxInputBatchDetail extends TaxInputBatch {
  /** Whether every row of the batch is in the user's scope (a decision needs it). */
  scopeComplete: boolean;
  perquisites: { employeeCode: string; employeeName: string; month: string; perquisiteType: string; value: string }[];
  pastSalary: { employeeCode: string; employeeName: string; source: string; fromMonth: string; toMonth: string; taxableSalary: string; tdsDeducted: string }[];
}

type Decision = { id: string; decision: 'APPROVE' | 'REJECT'; reason?: string };

export function TaxInputApprovals() {
  const qc = useQueryClient();
  const [openId, setOpenId] = useState<string | null>(null);
  const queue = useQuery({
    queryKey: ['payroll-extras', 'tax-input-batches'],
    queryFn: () => api<{ items: TaxInputBatch[] }>('/v1/payroll-extras/tax-input-batches?state=AWAITING_APPROVAL'),
  });
  const detail = useQuery({
    queryKey: ['payroll-extras', 'tax-input-batch', openId],
    queryFn: () => api<TaxInputBatchDetail>(`/v1/payroll-extras/tax-input-batches/${openId}`),
    enabled: openId !== null,
  });
  const decide = useMutation({
    mutationFn: ({ id, decision, reason }: Decision) => api<TaxInputBatchDetail>(`/v1/payroll-extras/tax-input-batches/${id}/decision`, { body: { decision, ...(reason ? { reason } : {}) } }),
    onSuccess: () => {
      setOpenId(null);
      void qc.invalidateQueries({ queryKey: ['payroll-extras'] });
    },
  });
  const reject = (id: string) => {
    const reason = window.prompt('Why is this batch rejected?');
    if (reason?.trim()) decide.mutate({ id, decision: 'REJECT', reason: reason.trim() });
  };
  const batches = queue.data?.items ?? [];
  return (
    <Section title="Batches awaiting approval">
      <Hint>Uploaded values feed the tax projection only once someone other than the uploader approves their batch.</Hint>
      <ErrorNote error={queue.error} />
      {queue.data && batches.length === 0 && <Empty>No uploaded batch is waiting for a decision.</Empty>}
      {batches.length > 0 && (
        <Table aria-label="Batches awaiting approval">
          <TableHeader>
            <TableRow>
              <TableHead scope="col">Upload</TableHead>
              <TableHead scope="col">File</TableHead>
              <TableHead scope="col">Rows</TableHead>
              <TableHead scope="col">Committed</TableHead>
              <TableHead scope="col">Action</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {batches.map((b) => (
              <TableRow key={b.id}>
                <TableCell>{BATCH_NAMES[b.template] ?? b.template}</TableCell>
                <TableCell>{b.fileName}</TableCell>
                <TableCell>{b.rowCount}</TableCell>
                <TableCell>
                  <When at={b.committedAt} />
                </TableCell>
                <RowActionsCell>
                  <RowActions>
                    <Button type="button" variant="outline" size="sm" onClick={() => setOpenId(openId === b.id ? null : b.id)}>
                      {openId === b.id ? 'Hide rows' : 'Show rows'}
                    </Button>
                    {b.yours ? (
                      <span>Uploaded by you: someone else decides it.</span>
                    ) : (
                      <>
                        <Button type="button" size="sm" disabled={decide.isPending} onClick={() => decide.mutate({ id: b.id, decision: 'APPROVE' })}>
                          Approve
                        </Button>
                        <Button type="button" variant="danger" size="sm" disabled={decide.isPending} onClick={() => reject(b.id)}>
                          Reject
                        </Button>
                      </>
                    )}
                  </RowActions>
                </RowActionsCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      <ErrorNote error={decide.error ?? detail.error} />
      {openId && detail.data && <BatchRows batch={detail.data} />}
    </Section>
  );
}

/** The values one batch recorded, as far as the user's scope reaches. */
function BatchRows({ batch }: { batch: TaxInputBatchDetail }) {
  return (
    <>
      {!batch.scopeComplete && <Hint role="note">Some rows of this batch are outside your scope, so someone whose scope covers all of them decides it.</Hint>}
      {batch.perquisites.length > 0 && (
        <Table aria-label="Perquisites in the batch">
          <TableHeader>
            <TableRow>
              <TableHead scope="col">Employee</TableHead>
              <TableHead scope="col">Month</TableHead>
              <TableHead scope="col">Type</TableHead>
              <TableHead scope="col">Value</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {batch.perquisites.map((p) => (
              <TableRow key={`${p.employeeCode}@${p.month}@${p.perquisiteType}`}>
                <TableCell>
                  {p.employeeName} ({p.employeeCode})
                </TableCell>
                <TableCell>{formatMonth(p.month)}</TableCell>
                <TableCell>{plain(p.perquisiteType)}</TableCell>
                <TableCell>{amount(p.value)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      {batch.pastSalary.length > 0 && (
        <Table aria-label="Past salary in the batch">
          <TableHeader>
            <TableRow>
              <TableHead scope="col">Employee</TableHead>
              <TableHead scope="col">Source</TableHead>
              <TableHead scope="col">Months</TableHead>
              <TableHead scope="col">Taxable salary</TableHead>
              <TableHead scope="col">TDS deducted</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {batch.pastSalary.map((s) => (
              <TableRow key={`${s.employeeCode}@${s.source}`}>
                <TableCell>
                  {s.employeeName} ({s.employeeCode})
                </TableCell>
                <TableCell>{plain(s.source)}</TableCell>
                <TableCell>
                  {formatMonth(s.fromMonth)} to {formatMonth(s.toMonth)}
                </TableCell>
                <TableCell>{amount(s.taxableSalary)}</TableCell>
                <TableCell>{amount(s.tdsDeducted)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </>
  );
}
