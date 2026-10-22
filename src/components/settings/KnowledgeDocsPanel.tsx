// src/components/settings/KnowledgeDocsPanel.tsx
//
// Free-tier "Interview Knowledge" settings panel (docs/specs/oss-knowledge-rag-spec.md).
// Deliberately its own file (see
// electron/services/interviewKnowledge/InterviewKnowledgeRetriever.ts's
// header for why) — NOT ProfileIntelligenceSettings.tsx. Every IPC call here
// goes through knowledge-doc:*/knowledge-collection:* channels, which are
// grep-tested to never call isProOrTrialActive()
// (electron/services/interviewKnowledge/__tests__/InterviewKnowledgeIpcFree.test.mjs).
//
// Documents are grouped into "collections" (a company/interview — "Acme Corp,
// onsite loop") so a resume + that company's JD + interviewer notes retrieve
// together, scoped to whichever collection is ACTIVE, instead of searching
// every company's documents at once. The active collection also decides where
// new uploads land.

import React, { useCallback, useEffect, useState } from 'react';
import { Building2, ChevronDown, FileText, FolderOpen, Loader2, Pencil, Plus, RefreshCw, Trash2, Upload } from 'lucide-react';
import { useT } from '../../i18n';

interface KnowledgeDoc {
    id: string;
    title: string;
    content: string;
    contentSha256: string;
    source: string;
    createdAt: string;
    collectionId: string | null;
    docType: string;
}

interface KnowledgeCollection {
    id: string;
    name: string;
    interviewerName: string | null;
    contextNotes: string | null;
    createdAt: string;
}

const StatusBadge: React.FC<{ id: string }> = ({ id }) => {
    const t = useT();
    const [status, setStatus] = useState<{ status: string; chunkCount: number } | null>(null);

    useEffect(() => {
        let cancelled = false;
        const poll = async () => {
            try {
                const res = await window.electronAPI.knowledgeDocGetStatus(id);
                if (!cancelled && res?.success) setStatus({ status: res.status, chunkCount: res.chunkCount });
            } catch { /* best-effort */ }
        };
        void poll();
        // Indexing runs fire-and-forget in the main process — poll briefly so
        // the badge moves from "indexing" to "ready" without a manual refresh.
        const id2 = setInterval(poll, 2000);
        return () => { cancelled = true; clearInterval(id2); };
    }, [id]);

    if (!status) return null;
    const label = status.status === 'ready' ? t('Ready')
        : status.status === 'indexing' ? t('Indexing…')
        : status.status === 'lexical_only' ? t('Lexical only')
        : status.status === 'failed' ? t('Failed')
        : t('Pending');
    const tone = status.status === 'ready' ? 'text-green-400 border-green-500/30 bg-green-500/10'
        : status.status === 'failed' ? 'text-red-400 border-red-500/30 bg-red-500/10'
        : 'text-text-tertiary border-border-subtle bg-bg-main';
    return (
        <span className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium ${tone}`}>
            {status.status === 'indexing' ? <Loader2 size={10} className="animate-spin" /> : null}
            {label}{status.chunkCount ? ` · ${status.chunkCount}` : ''}
        </span>
    );
};

export const KnowledgeDocsPanel: React.FC = () => {
    const t = useT();
    const [collections, setCollections] = useState<KnowledgeCollection[]>([]);
    const [activeId, setActiveId] = useState<string | null>(null); // company id, or null = Unfiled
    const [docs, setDocs] = useState<KnowledgeDoc[]>([]);
    const [pasteTitle, setPasteTitle] = useState('');
    const [pasteText, setPasteText] = useState('');
    const [busy, setBusy] = useState(false);
    const [notice, setNotice] = useState<string | null>(null);
    // 'closed' | 'create' | 'edit' — ONE form serves both (reworked 2026-10-21:
    // the old version only ever created, so renaming/updating an existing
    // company's interviewer or notes had no path in this UI at all, even
    // though the backend IPC (knowledgeCollectionUpdate) already supported it).
    const [companyFormMode, setCompanyFormMode] = useState<'closed' | 'create' | 'edit'>('closed');
    const [editingCompanyId, setEditingCompanyId] = useState<string | null>(null);
    const [newCompanyName, setNewCompanyName] = useState('');
    const [newInterviewer, setNewInterviewer] = useState('');
    const [newNotes, setNewNotes] = useState('');
    // Interviewer/notes start collapsed — most companies are created with
    // just a name, and showing three stacked fields up front (one tiny
    // modal-less form, read as "really bad" before this rework) added
    // friction to the common case for no benefit.
    const [showCompanyDetails, setShowCompanyDetails] = useState(false);
    const [showPicker, setShowPicker] = useState(false);
    // Manual reindex (2026-10-22, user: "can you add a button at least so
    // we can manually trigger indexing" — docs added via the MCP server
    // were observed stuck at 0 chunks with the automatic startup/lazy
    // ensureAllIndexed() kicks never visibly completing for them).
    const [reindexing, setReindexing] = useState(false);
    const [reindexResult, setReindexResult] = useState<'ok' | 'error' | null>(null);
    const onReindexAll = useCallback(async () => {
        setReindexing(true);
        setReindexResult(null);
        try {
            const res = await window.electronAPI.knowledgeDocReindexAll();
            setReindexResult(res?.success ? 'ok' : 'error');
        } catch {
            setReindexResult('error');
        } finally {
            setReindexing(false);
            setTimeout(() => setReindexResult(null), 4000);
        }
    }, []);
    // The "add document" box used to be a big, always-open form (Title +
    // Paste text + Type + three buttons) sitting permanently between the
    // company picker and the doc list — most of the time nobody is adding
    // anything right then. Collapsed by default now; file/folder upload are
    // one click with NO form to open at all (the easy path asked for), and
    // only the paste-text flow (which genuinely needs fields) expands this.
    const [showPasteForm, setShowPasteForm] = useState(false);
    const [pasteDocType, setPasteDocType] = useState<'other' | 'resume' | 'company' | 'interviewer' | 'role'>('other');
    // Which company's docs the LIST shows — separate from `activeId` (the
    // retrieval scope new uploads land in and answers search by default).
    // Previously these were the same state, which meant the only way to see
    // a company's documents was to make it the active one first, and there
    // was no way to see everything at once. undefined = All companies
    // (default, matches knowledgeDocList()'s own "no arg = every doc").
    const [docFilterId, setDocFilterId] = useState<string | null | undefined>(undefined);
    const [selectedDocIds, setSelectedDocIds] = useState<Set<string>>(new Set());
    const [bulkDeletingDocs, setBulkDeletingDocs] = useState(false);

    const flashNotice = (text: string) => {
        setNotice(text);
        setTimeout(() => setNotice(null), 3000);
    };

    const refreshCollections = useCallback(async () => {
        try {
            const res = await window.electronAPI.knowledgeCollectionList();
            if (res?.success) setCollections(res.collections);
        } catch { /* best-effort */ }
    }, []);

    const refreshDocs = useCallback(async (collectionId: string | null | undefined) => {
        try {
            const res = await window.electronAPI.knowledgeDocList(collectionId);
            if (res?.success) setDocs(res.docs);
        } catch { /* best-effort */ }
    }, []);

    // Load collections + whichever one is currently active (persisted in the
    // main process, so it survives closing/reopening Settings).
    useEffect(() => {
        (async () => {
            await refreshCollections();
            try {
                const res = await window.electronAPI.knowledgeCollectionGetActive();
                setActiveId(res?.success ? res.activeCollectionId : null);
            } catch { setActiveId(null); }
        })();
    }, [refreshCollections]);

    useEffect(() => { void refreshDocs(docFilterId); }, [docFilterId, refreshDocs]);
    // Selection is meaningless once the visible list changes underneath it.
    useEffect(() => { setSelectedDocIds(new Set()); }, [docFilterId]);

    const onSelectCompany = useCallback(async (id: string | null) => {
        setActiveId(id);
        setShowPicker(false);
        try { await window.electronAPI.knowledgeCollectionSetActive(id); } catch { /* best-effort */ }
    }, []);

    const closeCompanyForm = useCallback(() => {
        setCompanyFormMode('closed');
        setEditingCompanyId(null);
        setNewCompanyName(''); setNewInterviewer(''); setNewNotes('');
        setShowCompanyDetails(false);
    }, []);

    const startCreateCompany = useCallback(() => {
        setShowPicker(false);
        setEditingCompanyId(null);
        setNewCompanyName(''); setNewInterviewer(''); setNewNotes('');
        setShowCompanyDetails(false);
        setCompanyFormMode('create');
    }, []);

    const startEditCompany = useCallback((c: KnowledgeCollection) => {
        setShowPicker(false);
        setEditingCompanyId(c.id);
        setNewCompanyName(c.name);
        setNewInterviewer(c.interviewerName || '');
        setNewNotes(c.contextNotes || '');
        // Prefilled fields should be visible immediately in edit mode — a
        // company being edited specifically to add/change those details
        // must not open with them hidden behind a toggle.
        setShowCompanyDetails(Boolean(c.interviewerName || c.contextNotes));
        setCompanyFormMode('edit');
    }, []);

    // ONE save path for both create and edit — same fields, same validation,
    // only the IPC call and post-save step differ.
    const onSaveCompany = useCallback(async () => {
        if (!newCompanyName.trim()) return;
        setBusy(true);
        try {
            if (companyFormMode === 'edit' && editingCompanyId) {
                const res = await window.electronAPI.knowledgeCollectionUpdate(editingCompanyId, {
                    name: newCompanyName,
                    interviewerName: newInterviewer || null,
                    contextNotes: newNotes || null,
                });
                if (res?.success) {
                    await refreshCollections();
                    closeCompanyForm();
                } else {
                    flashNotice(res?.error || t('Could not update company.'));
                }
                return;
            }
            const res = await window.electronAPI.knowledgeCollectionCreate({
                name: newCompanyName,
                interviewerName: newInterviewer || undefined,
                contextNotes: newNotes || undefined,
            });
            if (res?.success && res.collection) {
                await refreshCollections();
                await onSelectCompany(res.collection.id);
                closeCompanyForm();
            } else {
                flashNotice(res?.error || t('Could not create company.'));
            }
        } finally { setBusy(false); }
    }, [companyFormMode, editingCompanyId, newCompanyName, newInterviewer, newNotes, refreshCollections, onSelectCompany, closeCompanyForm, t]);

    const onDeleteCompany = useCallback(async (id: string) => {
        setBusy(true);
        try {
            await window.electronAPI.knowledgeCollectionDelete(id);
            await refreshCollections();
            if (activeId === id) await onSelectCompany(null);
            else await refreshDocs(docFilterId);
        } finally { setBusy(false); }
    }, [activeId, docFilterId, refreshCollections, refreshDocs, onSelectCompany]);

    const onAddPaste = useCallback(async () => {
        if (!pasteText.trim()) return;
        setBusy(true);
        try {
            const res = await window.electronAPI.knowledgeDocAddText({ title: pasteTitle, content: pasteText, collectionId: activeId, docType: pasteDocType });
            if (res?.success) {
                setPasteTitle('');
                setPasteText('');
                setShowPasteForm(false);
                await refreshDocs(docFilterId);
            } else {
                flashNotice(res?.error || t('Could not add text.'));
            }
        } finally { setBusy(false); }
    }, [pasteTitle, pasteText, activeId, docFilterId, pasteDocType, refreshDocs, t]);

    const onAddFile = useCallback(async () => {
        setBusy(true);
        try {
            const res = await window.electronAPI.knowledgeDocAddFile({ collectionId: activeId, docType: pasteDocType });
            if (res?.success) await refreshDocs(docFilterId);
            else if (!res?.cancelled) flashNotice(res?.error || t('Could not add file.'));
        } finally { setBusy(false); }
    }, [activeId, docFilterId, pasteDocType, refreshDocs, t]);

    const onAddFolder = useCallback(async () => {
        setBusy(true);
        try {
            const res = await window.electronAPI.knowledgeDocAddFolder({ collectionId: activeId });
            if (res?.success) {
                await refreshDocs(docFilterId);
                flashNotice(t('Added {added}, skipped {skipped}.').replace('{added}', String(res.added ?? 0)).replace('{skipped}', String(res.skipped ?? 0)));
            } else if (!res?.cancelled) {
                flashNotice(res?.error || t('Could not scan folder.'));
            }
        } finally { setBusy(false); }
    }, [activeId, docFilterId, refreshDocs, t]);

    const onDelete = useCallback(async (id: string) => {
        setBusy(true);
        try {
            await window.electronAPI.knowledgeDocDelete(id);
            await refreshDocs(docFilterId);
        } finally { setBusy(false); }
    }, [docFilterId, refreshDocs]);

    // Bulk delete — select several docs (any company, if the filter is "All")
    // and remove them in one confirm instead of one Trash click at a time.
    const toggleDocSelected = useCallback((id: string) => {
        setSelectedDocIds((prev) => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id); else next.add(id);
            return next;
        });
    }, []);

    const onBulkDeleteDocs = useCallback(async () => {
        if (selectedDocIds.size === 0) return;
        setBulkDeletingDocs(true);
        try {
            const ids = Array.from(selectedDocIds);
            const results = await Promise.all(ids.map((id) => window.electronAPI.knowledgeDocDelete(id)));
            const failed = results.filter((r) => !r?.success).length;
            setSelectedDocIds(new Set());
            await refreshDocs(docFilterId);
            if (failed > 0) flashNotice(t('{failed} of {total} could not be deleted.').replace('{failed}', String(failed)).replace('{total}', String(ids.length)));
        } finally { setBulkDeletingDocs(false); }
    }, [selectedDocIds, docFilterId, refreshDocs, t]);

    // Retag an EXISTING doc to a different company (or Unfiled). Previously
    // a doc's company could only be set at upload time — moving one meant
    // deleting and re-adding it, losing its indexing progress for no reason.
    const onMoveDoc = useCallback(async (docId: string, collectionId: string | null) => {
        setBusy(true);
        try {
            const res = await window.electronAPI.knowledgeDocSetCollection(docId, collectionId);
            if (res?.success) {
                // The doc just left the list scoped to the CURRENTLY active
                // company (or arrived from elsewhere) — refresh against
                // whatever is active now, not a stale local splice.
                await refreshDocs(docFilterId);
            } else {
                flashNotice(res?.error || t('Could not move document.'));
            }
        } finally { setBusy(false); }
    }, [docFilterId, refreshDocs, t]);

    const activeCompany = collections.find((c) => c.id === activeId) || null;

    return (
        <div className="space-y-6 max-w-2xl" data-settings-stagger>
            <header>
                <div className="flex items-start justify-between gap-3 mb-1">
                    <h3 className="text-lg font-bold text-text-primary">{t('Interview Knowledge')}</h3>
                    <button
                        type="button"
                        onClick={onReindexAll}
                        disabled={reindexing}
                        title={t('Re-run indexing for any document stuck pending — fixes docs added via MCP that never finished indexing automatically.')}
                        className="shrink-0 flex items-center gap-1.5 rounded-md border border-border-subtle px-2.5 py-1 text-[11px] text-text-secondary hover:text-text-primary hover:bg-bg-item-active disabled:opacity-50"
                    >
                        <RefreshCw size={11} className={reindexing ? 'animate-spin' : ''} />
                        {reindexing ? t('Indexing…') : reindexResult === 'ok' ? t('Done') : reindexResult === 'error' ? t('Failed') : t('Reindex all')}
                    </button>
                </div>
                <p className="text-xs text-text-secondary mb-5">
                    {t('Group documents by company so a resume, that company\'s JD, and interviewer notes retrieve together. Answers ground themselves automatically — no mode setup needed. Runs entirely on-device by default.')}
                </p>
            </header>

            {/* Company picker */}
            <section className="rounded-xl border border-border-subtle bg-bg-item-surface p-4 space-y-3">
                <div className="flex items-center gap-2">
                    <div className="relative min-w-0 flex-1">
                        <button
                            type="button"
                            onClick={() => setShowPicker((v) => !v)}
                            className="flex w-full items-center justify-between gap-2 rounded-lg border border-border-subtle bg-bg-input px-3 py-2 text-xs text-text-primary"
                        >
                            <span className="flex min-w-0 items-center gap-2">
                                <Building2 size={13} className="shrink-0 text-text-tertiary" />
                                <span className="truncate">{activeCompany ? activeCompany.name : t('Unfiled')}</span>
                            </span>
                            <ChevronDown size={13} className="shrink-0 text-text-tertiary" />
                        </button>
                        {showPicker ? (
                            <div className="absolute z-10 mt-1 w-full rounded-lg border border-border-subtle bg-bg-item-surface p-1 shadow-lg">
                                <button
                                    type="button"
                                    onClick={() => onSelectCompany(null)}
                                    className={`block w-full rounded-md px-2.5 py-1.5 text-left text-xs hover:bg-bg-item-active ${activeId === null ? 'text-accent-primary' : 'text-text-primary'}`}
                                >
                                    {t('Unfiled')}
                                </button>
                                {collections.map((c) => (
                                    <div key={c.id} className="flex items-center justify-between gap-1 rounded-md hover:bg-bg-item-active">
                                        <button
                                            type="button"
                                            onClick={() => onSelectCompany(c.id)}
                                            className={`flex-1 truncate px-2.5 py-1.5 text-left text-xs ${activeId === c.id ? 'text-accent-primary' : 'text-text-primary'}`}
                                        >
                                            {c.name}
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => startEditCompany(c)}
                                            aria-label={t('Edit company')}
                                            className="shrink-0 rounded p-1 text-text-tertiary hover:text-text-primary"
                                        >
                                            <Pencil size={12} />
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => onDeleteCompany(c.id)}
                                            aria-label={t('Delete company')}
                                            className="shrink-0 rounded p-1 mr-1 text-text-tertiary hover:text-red-400"
                                        >
                                            <Trash2 size={12} />
                                        </button>
                                    </div>
                                ))}
                            </div>
                        ) : null}
                    </div>
                    {/* A SECOND, always-visible way in (not just buried inside
                        the open dropdown) — creating a company is common
                        enough on first use that it should not require
                        opening the picker first to discover it exists. */}
                    <button
                        type="button"
                        onClick={startCreateCompany}
                        className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-border-subtle bg-bg-input px-3 py-2 text-xs font-medium text-accent-primary hover:bg-bg-item-active"
                    >
                        <Plus size={13} /> {t('New company')}
                    </button>
                </div>

                {activeCompany?.interviewerName || activeCompany?.contextNotes ? (
                    <div className="rounded-lg bg-bg-main/40 p-2.5 text-[11px] text-text-secondary space-y-0.5">
                        {activeCompany.interviewerName ? <div><span className="text-text-tertiary">{t('Interviewer:')}</span> {activeCompany.interviewerName}</div> : null}
                        {activeCompany.contextNotes ? <div><span className="text-text-tertiary">{t('Notes:')}</span> {activeCompany.contextNotes}</div> : null}
                    </div>
                ) : null}

                {companyFormMode !== 'closed' ? (
                    <div className="space-y-2.5 rounded-lg border border-accent-primary/40 bg-bg-main/40 p-3">
                        <div className="flex items-center justify-between">
                            <span className="text-[11px] font-semibold text-text-primary">
                                {companyFormMode === 'edit' ? t('Edit company') : t('New company')}
                            </span>
                        </div>
                        <input
                            type="text" value={newCompanyName} onChange={(e) => setNewCompanyName(e.target.value)}
                            placeholder={t('Company name')}
                            autoFocus
                            className="w-full rounded-md border border-border-subtle bg-bg-input px-2.5 py-1.5 text-xs text-text-primary focus:outline-none focus:border-accent-primary"
                        />
                        {showCompanyDetails ? (
                            <>
                                <input
                                    type="text" value={newInterviewer} onChange={(e) => setNewInterviewer(e.target.value)}
                                    placeholder={t('Interviewer name (optional)')}
                                    className="w-full rounded-md border border-border-subtle bg-bg-input px-2.5 py-1.5 text-xs text-text-primary focus:outline-none focus:border-accent-primary"
                                />
                                <textarea
                                    value={newNotes} onChange={(e) => setNewNotes(e.target.value)} rows={2}
                                    placeholder={t('Interview context notes (optional)')}
                                    className="w-full rounded-md border border-border-subtle bg-bg-input px-2.5 py-1.5 text-xs text-text-primary focus:outline-none focus:border-accent-primary resize-y"
                                />
                            </>
                        ) : (
                            <button
                                type="button"
                                onClick={() => setShowCompanyDetails(true)}
                                className="text-[11px] text-accent-primary hover:underline"
                            >
                                + {t('Add interviewer & notes (optional)')}
                            </button>
                        )}
                        <div className="flex gap-2 pt-0.5">
                            <button type="button" disabled={busy || !newCompanyName.trim()} onClick={onSaveCompany}
                                className="rounded-md bg-accent-primary px-3 py-1.5 text-[11px] font-medium text-white disabled:opacity-50">
                                {companyFormMode === 'edit' ? t('Save') : t('Create')}
                            </button>
                            <button type="button" onClick={closeCompanyForm}
                                className="rounded-md border border-border-subtle px-3 py-1.5 text-[11px] font-medium text-text-secondary">
                                {t('Cancel')}
                            </button>
                        </div>
                    </div>
                ) : null}
            </section>

            {/* Collapsed by default (2026-10-21 rework) — this used to be a big,
                permanently-open form sitting between the picker and the doc
                list even when nobody was adding anything. File/folder upload
                are now one click each with no form to open first; only the
                paste-text flow (which genuinely needs a title/type) expands
                anything. */}
            <section className="rounded-xl border border-border-subtle bg-bg-item-surface p-4">
                {!showPasteForm ? (
                    <div className="flex flex-wrap items-center gap-2">
                        <button
                            type="button"
                            disabled={busy}
                            onClick={onAddFile}
                            className="inline-flex items-center gap-1.5 rounded-md bg-accent-primary px-3 py-1.5 text-[11px] font-medium text-white transition-colors disabled:opacity-50"
                        >
                            <Upload size={12} /> {t('Add file')}
                        </button>
                        <button
                            type="button"
                            disabled={busy}
                            onClick={onAddFolder}
                            className="inline-flex items-center gap-1.5 rounded-md border border-border-subtle bg-bg-input px-3 py-1.5 text-[11px] font-medium text-text-secondary transition-colors hover:text-text-primary disabled:opacity-50"
                        >
                            <FolderOpen size={12} /> {t('Add folder')}
                        </button>
                        <button
                            type="button"
                            onClick={() => setShowPasteForm(true)}
                            className="text-[11px] text-accent-primary hover:underline"
                        >
                            {t('or paste text')}
                        </button>
                        {notice ? <span className="text-[10px] text-text-tertiary">{notice}</span> : null}
                    </div>
                ) : (
                    <div className="space-y-3">
                        <label className="block space-y-1">
                            <span className="text-[10px] font-medium uppercase tracking-wide text-text-secondary">{t('Title')}</span>
                            <input
                                type="text"
                                value={pasteTitle}
                                onChange={(e) => setPasteTitle(e.target.value)}
                                placeholder={t('e.g. Resume, Job Description')}
                                autoFocus
                                className="w-full rounded-lg border border-border-subtle bg-bg-input px-3 py-2 text-xs text-text-primary transition-colors focus:outline-none focus:border-accent-primary"
                            />
                        </label>
                        <label className="block space-y-1">
                            <span className="text-[10px] font-medium uppercase tracking-wide text-text-secondary">{t('Paste text')}</span>
                            <textarea
                                value={pasteText}
                                onChange={(e) => setPasteText(e.target.value)}
                                rows={5}
                                placeholder={t('Paste your resume, job description, or notes here…')}
                                className="w-full rounded-lg border border-border-subtle bg-bg-input px-3 py-2 text-xs text-text-primary transition-colors focus:outline-none focus:border-accent-primary resize-y"
                            />
                        </label>
                        <label className="block space-y-1">
                            <span className="text-[10px] font-medium uppercase tracking-wide text-text-secondary">{t('Type')}</span>
                            <select
                                value={pasteDocType}
                                onChange={(e) => setPasteDocType(e.target.value as typeof pasteDocType)}
                                className="w-full rounded-lg border border-border-subtle bg-bg-input px-3 py-2 text-xs text-text-primary transition-colors focus:outline-none focus:border-accent-primary"
                            >
                                <option value="other">{t('Other / General')}</option>
                                <option value="resume">{t('Resume')}</option>
                                <option value="company">{t('Company info')}</option>
                                <option value="interviewer">{t('Interviewer notes')}</option>
                                <option value="role">{t('Role / Job description')}</option>
                            </select>
                            <span className="block text-[10px] text-text-tertiary">
                                {t('Helps answers pull from the right document when a question is clearly about the company, the role, or the interviewer.')}
                            </span>
                        </label>
                        <div className="flex flex-wrap items-center gap-2">
                            <button
                                type="button"
                                disabled={busy || !pasteText.trim()}
                                onClick={onAddPaste}
                                className="rounded-md bg-accent-primary px-3 py-1.5 text-[11px] font-medium text-white transition-colors disabled:opacity-50"
                            >
                                {t('Add text')}
                            </button>
                            <button
                                type="button"
                                onClick={() => { setShowPasteForm(false); setPasteTitle(''); setPasteText(''); }}
                                className="rounded-md border border-border-subtle px-3 py-1.5 text-[11px] font-medium text-text-secondary"
                            >
                                {t('Cancel')}
                            </button>
                            {notice ? <span className="text-[10px] text-text-tertiary">{notice}</span> : null}
                        </div>
                    </div>
                )}
            </section>

            <section className="rounded-xl border border-border-subtle bg-bg-item-surface p-5 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                    <h4 className="text-xs font-semibold text-text-primary">{t('Documents')}</h4>
                    {/* Independent of the active-company picker above — this
                        only changes what the LIST shows, never what answers
                        search by default. "All companies" previously had no
                        way to be viewed at all; the list was always scoped to
                        whichever company happened to be active. */}
                    <select
                        value={docFilterId === undefined ? '__all__' : (docFilterId ?? '')}
                        onChange={(e) => setDocFilterId(e.target.value === '__all__' ? undefined : (e.target.value || null))}
                        aria-label={t('Filter by company')}
                        className="rounded-md border border-border-subtle bg-bg-input px-2 py-1 text-[11px] text-text-secondary focus:outline-none focus:border-accent-primary"
                    >
                        <option value="__all__">{t('All companies')}</option>
                        <option value="">{t('Unfiled')}</option>
                        {collections.map((c) => (
                            <option key={c.id} value={c.id}>{c.name}</option>
                        ))}
                    </select>
                </div>

                {selectedDocIds.size > 0 ? (
                    <div className="flex items-center justify-between gap-2 rounded-lg bg-accent-primary/10 px-3 py-1.5">
                        <span className="text-[11px] text-text-primary">
                            {t('{count} selected').replace('{count}', String(selectedDocIds.size))}
                        </span>
                        <div className="flex items-center gap-2">
                            <button type="button" onClick={() => setSelectedDocIds(new Set())} className="text-[11px] text-text-secondary hover:text-text-primary">
                                {t('Clear')}
                            </button>
                            <button
                                type="button"
                                disabled={bulkDeletingDocs}
                                onClick={onBulkDeleteDocs}
                                className="inline-flex items-center gap-1 rounded-md bg-red-500 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-red-600 disabled:opacity-60"
                            >
                                <Trash2 size={12} />
                                {bulkDeletingDocs ? t('Deleting…') : t('Delete {count}').replace('{count}', String(selectedDocIds.size))}
                            </button>
                        </div>
                    </div>
                ) : null}

                {docs.length === 0 ? (
                    <p className="text-[11px] text-text-tertiary">{t('Nothing added yet.')}</p>
                ) : (
                    <div className="space-y-1.5">
                        {docs.map((d) => (
                            <div key={d.id} className="flex items-center justify-between gap-3 rounded-lg px-2.5 py-2 hover:bg-bg-item-active">
                                <div className="min-w-0 flex items-center gap-2">
                                    <input
                                        type="checkbox"
                                        checked={selectedDocIds.has(d.id)}
                                        onChange={() => toggleDocSelected(d.id)}
                                        aria-label={t('Select {title}').replace('{title}', d.title)}
                                        className="shrink-0 accent-accent-primary"
                                    />
                                    <FileText size={13} className="shrink-0 text-text-tertiary" />
                                    <span className="truncate text-xs text-text-primary" title={d.title}>{d.title}</span>
                                    {d.docType && d.docType !== 'other' ? (
                                        <span className="shrink-0 rounded-full border border-border-subtle bg-bg-main px-1.5 py-0.5 text-[10px] text-text-tertiary">{d.docType}</span>
                                    ) : null}
                                    <StatusBadge id={d.id} />
                                </div>
                                <div className="flex shrink-0 items-center gap-1">
                                    {/* Retag to a different company — previously only settable
                                        at upload time, so a doc filed under the wrong company
                                        (or added before one existed) had no fix short of
                                        delete-and-re-add. */}
                                    <select
                                        value={d.collectionId ?? ''}
                                        onChange={(e) => onMoveDoc(d.id, e.target.value || null)}
                                        aria-label={t('Move to company')}
                                        className="rounded-md border border-border-subtle bg-bg-input px-1.5 py-1 text-[10px] text-text-secondary focus:outline-none focus:border-accent-primary"
                                    >
                                        <option value="">{t('Unfiled')}</option>
                                        {collections.map((c) => (
                                            <option key={c.id} value={c.id}>{c.name}</option>
                                        ))}
                                    </select>
                                    <button
                                        type="button"
                                        onClick={() => onDelete(d.id)}
                                        aria-label={t('Delete')}
                                        className="shrink-0 rounded-md p-1 text-text-tertiary transition-colors hover:text-red-400"
                                    >
                                        <Trash2 size={13} />
                                    </button>
                                </div>
                            </div>
                        ))}
                    </div>
                )}
            </section>
        </div>
    );
};
