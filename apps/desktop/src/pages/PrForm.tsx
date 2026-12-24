import { FormEvent, useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import type { PurchaseRequestDetail, PurchaseRequestItem, PurchaseRequestSignoff, PrStatus } from '@trf/shared';
import { PR_STATUSES, canAccessPr, canCreatePr, canEditPr, canDeletePr } from '@trf/shared';
import { messageOf } from '../lib/api';
import { useAuth } from '../lib/auth';
import { Icons } from '../components/Icons';
import { Field, FieldLock } from '../components/Fields';
import type { FieldOwner } from '../components/Fields';

interface FormItem {
  srNo: number;
  itemDescription: string;
  vendor: string;
  supplier: string;
  qty: number;
  uom: string;
}

interface FormSignoff {
  role: 'Requested By' | 'Verified By' | 'Approved By';
  name: string;
  designation: string;
  signature: string | null;
  signedAt: string | null;
  signedBy: number | null;
}

interface FormState {
  prNumber: string;
  prDate: string;
  remarks: string;
  items: FormItem[];
  signoffs: FormSignoff[];
  status: PrStatus;
}

const blank = (today: string): FormState => ({
  prNumber: '',
  prDate: today,
  remarks: '',
  items: [{ srNo: 1, itemDescription: '', vendor: '', supplier: '', qty: 1, uom: '' }],
  signoffs: [
    { role: 'Requested By', name: '', designation: '', signature: null, signedAt: null, signedBy: null },
    { role: 'Verified By', name: '', designation: '', signature: null, signedAt: null, signedBy: null },
    { role: 'Approved By', name: '', designation: '', signature: null, signedAt: null, signedBy: null },
  ],
  status: 'Draft',
});

const today = () => new Date().toISOString().slice(0, 10);

export function PrForm() {
  const { id } = useParams();
  const isEdit = Boolean(id);
  const navigate = useNavigate();
  const { employee, can } = useAuth();
  const canCreate = employee ? canCreatePr(employee) : false;
  const canAccess = employee ? canAccessPr(employee) : false;

  const [form, setForm] = useState<FormState>(() => blank(today()));
  const [version, setVersion] = useState<number | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(isEdit);

  useEffect(() => {
    if (!isEdit) return;
    let cancelled = false;
    void window.trf.request<PurchaseRequestDetail>({ method: 'GET', path: `/api/prs/${id}` }).then((res) => {
      if (cancelled) return;
      setLoading(false);
      if (!res.ok || !res.data) { setError(messageOf(res.data, 'This PR could not be loaded.')); return; }
      const pr = res.data;
      setVersion(pr.version);
      setForm({
        prNumber: pr.prNumber,
        prDate: pr.prDate,
        remarks: pr.remarks ?? '',
        items: pr.items.map(item => ({
          srNo: item.srNo,
          itemDescription: item.itemDescription,
          vendor: item.vendor ?? '',
          supplier: item.supplier ?? '',
          qty: item.qty,
          uom: item.uom,
        })),
        signoffs: pr.signoffs.map(s => ({
          role: s.role,
          name: s.name ?? '',
          designation: s.designation ?? '',
          signature: s.signature,
          signedAt: s.signedAt,
          signedBy: s.signedBy,
        })),
        status: pr.status,
      });
    });
    return () => { cancelled = true; };
  }, [id, isEdit]);

  // Auto-fill Requested By with logged-in user on create
  useEffect(() => {
    if (!isEdit && employee && form.signoffs[0].name === '') {
      setForm(prev => ({
        ...prev,
        signoffs: prev.signoffs.map((s, i) => i === 0 ? { ...s, name: employee.fullName, designation: employee.designation ?? '' } : s),
      }));
    }
  }, [isEdit, employee]);

  const setField = <K extends keyof FormState>(key: K, value: FormState[K]) => setForm((f) => ({ ...f, [key]: value }));

  const updateItem = (index: number, field: keyof FormItem, value: unknown) => {
    setForm(prev => ({
      ...prev,
      items: prev.items.map((item, i) => i === index ? { ...item, [field]: value } : item),
    }));
  };

  const updateSignoff = (index: number, field: keyof FormSignoff, value: unknown) => {
    setForm(prev => ({
      ...prev,
      signoffs: prev.signoffs.map((s, i) => i === index ? { ...s, [field]: value } : s),
    }));
  };

  const addItem = () => {
    setForm(prev => ({
      ...prev,
      items: [...prev.items, { srNo: prev.items.length + 1, itemDescription: '', vendor: '', supplier: '', qty: 1, uom: '' }],
    }));
  };

  const removeItem = (index: number) => {
    if (form.items.length <= 1) return;
    setForm(prev => ({
      ...prev,
      items: prev.items.filter((_, i) => i !== index).map((item, i) => ({ ...item, srNo: i + 1 })),
    }));
  };

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || !canCreate) return;

    const localFields: Record<string, string> = {};
    if (!form.prNumber.trim()) localFields.prNumber = 'PR Number is required.';
    if (!form.prDate) localFields.prDate = 'Date is required.';
    if (form.items.some(item => !item.itemDescription.trim())) localFields.itemDescription = 'Item description is required for all rows.';
    if (form.items.some(item => item.qty <= 0)) localFields.qty = 'Quantity must be greater than 0 for all rows.';
    if (form.items.some(item => !item.uom.trim())) localFields.uom = 'UOM is required for all rows.';

    if (Object.keys(localFields).length) {
      setFields(localFields);
      setError('Some details are not valid. Please check the highlighted fields.');
      return;
    }

    setBusy(true);
    setError(null);
    setFields({});

    const body = {
      prNumber: form.prNumber.trim(),
      prDate: form.prDate,
      remarks: form.remarks.trim() || null,
      status: form.status,
      items: form.items.map(item => ({
        itemDescription: item.itemDescription.trim(),
        vendor: item.vendor.trim() || null,
        supplier: item.supplier.trim() || null,
        qty: item.qty,
        uom: item.uom.trim(),
      })),
      signoffs: form.signoffs.map(s => ({
        role: s.role,
        name: s.name.trim() || null,
        designation: s.designation.trim() || null,
        signature: s.signature,
      })),
    };

    const res = isEdit
      ? await window.trf.request<PurchaseRequestDetail>({
          method: 'PATCH', path: `/api/prs/${id}`, body: { ...body, version },
        })
      : await window.trf.request<PurchaseRequestDetail>({ method: 'POST', path: '/api/prs', body });
    setBusy(false);

    if (!res.ok || !res.data) {
      setError(messageOf(res.data, isEdit ? 'The PR could not be saved.' : 'The PR could not be created.'));
      return;
    }
    navigate(`/prs/${res.data.id}`, { replace: true });
  }

  if (loading) return <div className="page"><p className="muted">Loading…</p></div>;
  if (!isEdit && !canCreate) return <div className="page"><p className="error-text">Only Purchase department users and Admins can create PRs.</p></div>;

  const lock: FieldOwner | undefined = (isEdit && form.status !== 'Draft') ? 'System' : undefined;

  return (
    <div className="page page--wide">
      <div className="page__head">
        <h1>{isEdit ? 'Edit PR' : 'New PR'}</h1>
        <div className="row">
          {isEdit && <a className="btn" href={`#/prs/${id}`}>Cancel</a>}
          {!isEdit && <a className="btn" href="#/prs">Cancel</a>}
        </div>
      </div>

      {error && <p className="error-text" role="alert">{error}</p>}

      <form className="pr-form" onSubmit={submit}>
        <section className="card">
          <header className="card__head">
            <h2>Purchase Request</h2>
            {!canCreate && <span className="badge badge--muted">Read-only</span>}
          </header>

          <div className="grid">
            <Field htmlFor="pr-number" label="PR No." lockOwner={isEdit ? 'System' : undefined} error={fields.prNumber}>
              <input id="pr-number" disabled={isEdit} value={form.prNumber}
                onChange={(e) => setForm(prev => ({ ...prev, prNumber: e.target.value }))} placeholder="Enter PR Number" />
            </Field>

            <Field htmlFor="pr-date" label="Date" lockOwner={lock} error={fields.prDate}>
              <input id="pr-date" type="date" required disabled={!canCreate || isEdit} value={form.prDate}
                onChange={(e) => setField('prDate', e.target.value)} />
            </Field>

            <Field htmlFor="pr-status" label="Status" lockOwner={lock}>
              <select id="pr-status" disabled={!canCreate || isEdit} value={form.status}
                onChange={(e) => setField('status', e.target.value as PrStatus)}>
                {PR_STATUSES.map(s => <option key={s} value={s}>{s}</option>)}
              </select>
            </Field>
          </div>

          <div className="card__section">
            <h3>Items</h3>
            {form.items.map((item, index) => (
              <div key={index} className="pr-item-row field-group">
                <span className="muted sr-no">{index + 1}</span>
                <Field htmlFor={`item-desc-${index}`} label="Item Description" lockOwner={lock} error={fields.itemDescription} className="field--grow">
                  <input id={`item-desc-${index}`} required disabled={!canCreate} value={item.itemDescription}
                    onChange={(e) => updateItem(index, 'itemDescription', e.target.value)} placeholder="Enter item description" />
                </Field>
                <Field htmlFor={`item-vendor-${index}`} label="Vendor" lockOwner={lock} className="field--grow">
                  <input id={`item-vendor-${index}`} disabled={!canCreate} value={item.vendor}
                    onChange={(e) => updateItem(index, 'vendor', e.target.value)} placeholder="Vendor" />
                </Field>
                <Field htmlFor={`item-supplier-${index}`} label="Supplier" lockOwner={lock} className="field--grow">
                  <input id={`item-supplier-${index}`} disabled={!canCreate} value={item.supplier}
                    onChange={(e) => updateItem(index, 'supplier', e.target.value)} placeholder="Supplier" />
                </Field>
                <Field htmlFor={`item-qty-${index}`} label="QTY" lockOwner={lock} error={fields.qty} className="field--compact">
                  <input id={`item-qty-${index}`} type="number" step="0.001" min="0.001" required disabled={!canCreate} value={item.qty}
                    onChange={(e) => updateItem(index, 'qty', Number(e.target.value) || 0)} />
                </Field>
                <Field htmlFor={`item-uom-${index}`} label="UOM" lockOwner={lock} error={fields.uom} className="field--compact">
                  <input id={`item-uom-${index}`} required disabled={!canCreate} value={item.uom}
                    onChange={(e) => updateItem(index, 'uom', e.target.value)} placeholder="UOM" />
                </Field>
                <button type="button" className="btn-icon btn-icon--danger" disabled={!canCreate || form.items.length <= 1} onClick={() => removeItem(index)} aria-label="Remove item" title="Remove">
                  <span aria-hidden>✕</span>
                </button>
              </div>
            ))}
            <button type="button" className="btn btn--ghost" disabled={!canCreate} onClick={addItem} style={{ marginTop: '8px' }}>
              <span aria-hidden>+</span> Add Item
            </button>
          </div>

          <Field htmlFor="pr-remarks" label="Remarks" lockOwner={lock}>
            <textarea id="pr-remarks" disabled={!canCreate} value={form.remarks}
              onChange={(e) => setField('remarks', e.target.value)} rows={3} placeholder="Remarks" />
          </Field>

          <div className="card__section">
            <h3>Sign-off</h3>
            <div className="signoff-table">
              <div className="signoff-header">
                <span style={{ width: '120px' }}>Role</span>
                <span style={{ flex: 1 }}>Name</span>
                <span style={{ flex: 1 }}>Designation</span>
                <span style={{ flex: 1 }}>Signature</span>
                <span style={{ width: '100px' }}>Date</span>
              </div>
              {form.signoffs.map((signoff, index) => (
                <div key={index} className="signoff-row field-group">
                  <span className="muted" style={{ fontWeight: 500 }}>{signoff.role}</span>
                  <Field htmlFor={`signoff-name-${index}`} label="" lockOwner={lock} className="field--grow">
                    <input id={`signoff-name-${index}`} disabled={!canCreate || index > 0} value={signoff.name}
                      onChange={(e) => updateSignoff(index, 'name', e.target.value)} placeholder="Name" />
                  </Field>
                  <Field htmlFor={`signoff-designation-${index}`} label="" lockOwner={lock} className="field--grow">
                    <input id={`signoff-designation-${index}`} disabled={!canCreate || index > 0} value={signoff.designation}
                      onChange={(e) => updateSignoff(index, 'designation', e.target.value)} placeholder="Designation" />
                  </Field>
                  <Field htmlFor={`signoff-signature-${index}`} label="" lockOwner={lock} className="field--grow">
                    <input id={`signoff-signature-${index}`} type="text" disabled={!canCreate} value={signoff.signature ?? ''}
                      onChange={(e) => updateSignoff(index, 'signature', e.target.value)} placeholder="Signature (Base64 or text)" />
                  </Field>
                  <span className="muted">{signoff.signedAt ? formatDate(signoff.signedAt) : '—'}</span>
                </div>
              ))}
            </div>
          </div>

          <div className="card__foot">
            <div className="row">
              <button type="submit" className="btn btn--primary" disabled={busy || !canCreate}>
                {busy ? 'Saving…' : isEdit ? 'Save Changes' : 'Create PR'}
              </button>
            </div>
          </div>
        </section>
      </form>
    </div>
  );
}

function formatDate(value: string | null | undefined): string {
  if (!value) return '—';
  const date = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00`) : new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString('en-GB').replace(/\//g, '.');
}