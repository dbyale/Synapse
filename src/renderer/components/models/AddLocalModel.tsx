import React, { useState, useMemo, useEffect } from 'react';
import { X, Plus, Upload, Trash2 } from 'lucide-react';

interface AddLocalModelModalProps {
  onClose: () => void;
  onAdd: (
    name: string,
    author: string,
    modelPaths: string[],
    projectorPaths: string[],
    fileHandling: 'keep' | 'move',
    mergeParts: boolean,
  ) => Promise<void>;
}

const GGUF_FILTER = [{ name: 'GGUF Models', extensions: ['gguf'] }];

// Same shape the split-download flow uses (name-00001-of-00003.gguf).
const SPLIT_PART_RE = /^(.*?)-(\d{4,5})-of-(\d{4,5})\.gguf$/i;

// Must match the folder sanitizing in registerLocalModel, so the modal can
// follow the merge progress events keyed by the synthetic repo id.
const sanitize = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, '_');

export default function AddLocalModelModal({
  onClose,
  onAdd,
}: AddLocalModelModalProps) {
  const [name, setName] = useState('');
  const [author, setAuthor] = useState('');
  const [modelPaths, setModelPaths] = useState<string[]>([]);
  const [projectorPaths, setProjectorPaths] = useState<string[]>([]);
  const [fileHandling, setFileHandling] = useState<'keep' | 'move'>('keep');
  const [mergeParts, setMergeParts] = useState(true);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [mergeStatus, setMergeStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Multi-part models can be merged after a move, exactly like a split
  // download merges once every part lands.
  const splitPartNames = useMemo(
    () =>
      modelPaths
        .map((p) => p.split(/[\\/]/).pop() ?? '')
        .filter((f) => SPLIT_PART_RE.test(f))
        .sort((a, b) => a.localeCompare(b)),
    [modelPaths],
  );
  const canMergeParts = splitPartNames.length > 1;
  const mergeWillRun =
    isSubmitting &&
    fileHandling === 'move' &&
    mergeParts &&
    canMergeParts &&
    mergeStatus !== null;

  // Mirror the main-process merge progress into the modal while submitting.
  useEffect(() => {
    if (!isSubmitting || fileHandling !== 'move' || !mergeParts) {
      return undefined;
    }
    if (!window.electronAPI) return undefined;

    const unsubscribe = window.electronAPI.onDownloadProgress(
      (progress: any) => {
        if (!progress.merge) return;
        if (progress.status === 'failed' || progress.status === 'cancelled') {
          setMergeStatus(null);
        } else if (progress.status === 'completed') {
          setMergeStatus(null);
        } else if (progress.status === 'merging') {
          setMergeStatus('Merging parts into one file…');
        }
      },
    );

    return () => {
      if (typeof unsubscribe === 'function') unsubscribe();
    };
  }, [isSubmitting, fileHandling, mergeParts]);

  // ── Native file picker via Electron dialog ──────────────────────────────
  const browseModels = async () => {
    try {
      setError(null);
      const paths = await window.electronAPI.browseForFiles({
        title: 'Select Model File(s)',
        filters: GGUF_FILTER,
        multiSelections: true,
      });

      if (paths && paths.length > 0) {
        setModelPaths((prev) => {
          const newPaths = paths.filter((p) => !prev.includes(p));
          return [...prev, ...newPaths];
        });

        // Auto-fill name from first file if still empty
        if (!name.trim()) {
          const basename = paths[0].split(/[\\/]/).pop() ?? '';
          setName(basename.replace(/\.gguf$/i, ''));
        }

        // Auto-fill author if still empty
        if (!author.trim()) {
          setAuthor('Local');
        }
      }
    } catch (err) {
      console.error('Browse models error:', err);
      setError('Failed to browse for files');
    }
  };

  const browseProjectors = async () => {
    try {
      setError(null);
      const paths = await window.electronAPI.browseForFiles({
        title: 'Select Projector File(s)',
        filters: GGUF_FILTER,
        multiSelections: true,
      });

      if (paths && paths.length > 0) {
        setProjectorPaths((prev) => {
          const newPaths = paths.filter((p) => !prev.includes(p));
          return [...prev, ...newPaths];
        });
      }
    } catch (err) {
      console.error('Browse projectors error:', err);
      setError('Failed to browse for files');
    }
  };

  const removeModel = (p: string) =>
    setModelPaths((prev) => prev.filter((x) => x !== p));

  const removeProjector = (p: string) =>
    setProjectorPaths((prev) => prev.filter((x) => x !== p));

  const filename = (p: string) => p.split(/[\\/]/).pop() ?? p;

  // ── Cancel an in-flight parts merge (move mode) ──────────────────────────
  const cancelMergeInProgress = () => {
    const repoId = `${sanitize(author.trim())}/${sanitize(name.trim())}`;
    window.electronAPI
      .cancelMerge(repoId, splitPartNames[0])
      .catch((err) => console.error('Cancel merge failed:', err));
  };

  // ── Submit ───────────────────────────────────────────────────────────────
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (!name.trim()) {
      setError('Model name is required');
      return;
    }

    if (!author.trim()) {
      setError('Author is required');
      return;
    }

    if (modelPaths.length === 0) {
      setError('At least one model file is required');
      return;
    }

    setIsSubmitting(true);
    try {
      await onAdd(
        name.trim(),
        author.trim(),
        modelPaths,
        projectorPaths,
        fileHandling,
        fileHandling === 'move' && canMergeParts ? mergeParts : false,
      );
      // Reset form on success
      setName('');
      setAuthor('');
      setModelPaths([]);
      setProjectorPaths([]);
      setMergeStatus(null);
      onClose();
    } catch (err: any) {
      console.error('Add model error:', err);
      setError(err.message || 'Failed to add model');
    } finally {
      setIsSubmitting(false);
      setMergeStatus(null);
    }
  };

  const isValid =
    name.trim().length > 0 && author.trim().length > 0 && modelPaths.length > 0;

  return (
    <div className="alm-overlay" onClick={onClose}>
      <div
        className="alm-modal"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="alm-title"
      >
        {/* Header */}
        <div className="alm-header">
          <h2 id="alm-title" className="alm-title">
            Add Local Model
          </h2>
          <button
            type="button"
            className="alm-close"
            onClick={onClose}
            aria-label="Close"
            disabled={isSubmitting}
          >
            <X size={18} />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="alm-body">
          {/* Error message */}
          {error && (
            <div className="alm-error">
              <span>{error}</span>
            </div>
          )}

          {/* Author */}
          <div className="alm-field">
            <label className="alm-label" htmlFor="alm-author">
              Author <span className="alm-required">*</span>
            </label>
            <input
              id="alm-author"
              className="input-base alm-input"
              placeholder="e.g. Local, MyOrg"
              value={author}
              onChange={(e) => setAuthor(e.target.value)}
              disabled={isSubmitting}
            />
          </div>

          {/* Name */}
          <div className="alm-field">
            <label className="alm-label" htmlFor="alm-name">
              Model Name <span className="alm-required">*</span>
            </label>
            <input
              id="alm-name"
              className="input-base alm-input"
              placeholder="e.g. My Fine-tuned Llama"
              value={name}
              onChange={(e) => setName(e.target.value)}
              disabled={isSubmitting}
              autoFocus
            />
          </div>

          {/* Model Files */}
          <div className="alm-field">
            <label className="alm-label">
              Model File(s) <span className="alm-required">*</span>
              <span className="alm-hint">.gguf</span>
            </label>
            <button
              type="button"
              className="alm-upload-btn"
              onClick={browseModels}
              disabled={isSubmitting}
            >
              <Upload size={14} /> Choose File(s)
            </button>
            {modelPaths.length > 0 && (
              <ul className="alm-file-list">
                {modelPaths.map((p) => (
                  <li key={p} className="alm-file-item">
                    <span className="alm-file-name" title={p}>
                      {filename(p)}
                    </span>
                    <button
                      type="button"
                      className="alm-file-remove"
                      onClick={() => removeModel(p)}
                      disabled={isSubmitting}
                      aria-label={`Remove ${filename(p)}`}
                    >
                      <Trash2 size={13} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* Projector Files */}
          <div className="alm-field">
            <label className="alm-label">
              Projector(s)
              <span className="alm-hint">optional · mmproj .gguf</span>
            </label>
            <button
              type="button"
              className="alm-upload-btn"
              onClick={browseProjectors}
              disabled={isSubmitting}
            >
              <Upload size={14} /> Choose Projector(s)
            </button>
            {projectorPaths.length > 0 && (
              <ul className="alm-file-list">
                {projectorPaths.map((p) => (
                  <li key={p} className="alm-file-item">
                    <span className="alm-file-name" title={p}>
                      {filename(p)}
                    </span>
                    <button
                      type="button"
                      className="alm-file-remove"
                      onClick={() => removeProjector(p)}
                      disabled={isSubmitting}
                      aria-label={`Remove ${filename(p)}`}
                    >
                      <Trash2 size={13} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* File Handling */}
          {modelPaths.length > 0 && (
            <div className="alm-field">
              <div className="alm-label">
                File Handling{' '}
                <span className="alm-hint">model files are large</span>
              </div>
              <div className="alm-radio-group">
                <label
                  className={`alm-radio${
                    fileHandling === 'keep' ? ' alm-radio--selected' : ''
                  }`}
                  htmlFor="alm-handling-keep"
                >
                  <input
                    id="alm-handling-keep"
                    type="radio"
                    name="alm-file-handling"
                    value="keep"
                    checked={fileHandling === 'keep'}
                    onChange={() => setFileHandling('keep')}
                    disabled={isSubmitting}
                  />
                  <span className="alm-radio-text">
                    <span className="alm-radio-title">Keep original files</span>
                    <span className="alm-radio-desc">
                      Nothing is copied or moved — Synapse runs the model
                      straight from its current folder.
                    </span>
                  </span>
                </label>
                <label
                  className={`alm-radio${
                    fileHandling === 'move' ? ' alm-radio--selected' : ''
                  }`}
                  htmlFor="alm-handling-move"
                >
                  <input
                    id="alm-handling-move"
                    type="radio"
                    name="alm-file-handling"
                    value="move"
                    checked={fileHandling === 'move'}
                    onChange={() => setFileHandling('move')}
                    disabled={isSubmitting}
                  />
                  <span className="alm-radio-text">
                    <span className="alm-radio-title">
                      Move files into Synapse
                    </span>
                    <span className="alm-radio-desc">
                      Files are relocated (not copied) into the Synapse model
                      folder. Same-drive moves are instant.
                    </span>
                  </span>
                </label>
              </div>
              {fileHandling === 'move' && canMergeParts && (
                <label className="alm-checkbox" htmlFor="alm-merge-parts">
                  <input
                    id="alm-merge-parts"
                    type="checkbox"
                    checked={mergeParts}
                    onChange={(e) => setMergeParts(e.target.checked)}
                    disabled={isSubmitting}
                  />
                  Merge {splitPartNames.length} split parts into one file
                </label>
              )}
            </div>
          )}

          {/* Footer */}
          <div className="alm-footer">
            {mergeWillRun && (
              <button
                type="button"
                className="alm-btn alm-btn--cancel"
                onClick={cancelMergeInProgress}
              >
                Cancel Merge
              </button>
            )}
            <button
              type="button"
              className="alm-btn alm-btn--cancel"
              onClick={onClose}
              disabled={isSubmitting}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="alm-btn alm-btn--submit btn-accent"
              disabled={!isValid || isSubmitting}
            >
              {isSubmitting ? (
                mergeStatus || 'Adding...'
              ) : (
                <>
                  <Plus size={15} /> Add Model
                </>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
