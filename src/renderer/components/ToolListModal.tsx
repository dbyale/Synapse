import { MouseEvent, KeyboardEvent } from 'react';
import { Shield, X } from 'lucide-react';
import './styles/ToolListModal.css';

interface ToolInfo {
  name: string;
  label: string;
  description: string;
  descriptionForHuman?: string;
  icon?: string;
  displayType?: string;
  tags?: string[];
}

interface ToolListModalProps {
  title: string;
  description?: string;
  tools: ToolInfo[];
  onClose: () => void;
  editTools?: string[];
  onToolToggle?: (key: string) => void;
  /**
   * Enabled tools the profile wants approved by hand on every call
   * (Profile.toolApprovals). Passed together with onApprovalToggle: an
   * approval control on a tool that is not switched on is meaningless, so the
   * caller decides whether this list is being edited at all.
   */
  toolApprovals?: string[];
  onApprovalToggle?: (key: string) => void;
}

export default function ToolListModal({
  title,
  description,
  tools,
  onClose,
  editTools,
  onToolToggle,
  toolApprovals,
  onApprovalToggle,
}: ToolListModalProps) {
  const handleOverlayClick = (e: MouseEvent<HTMLDivElement>) => {
    if (e.target === e.currentTarget) onClose();
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') onClose();
  };

  return (
    <div
      className="tlm-overlay"
      onClick={handleOverlayClick}
      onKeyDown={handleKeyDown}
      role="dialog"
      aria-modal="true"
      aria-label={`${title} tools`}
    >
      <div className="tlm-dialog">
        <div className="tlm-header">
          <h2 className="tlm-title">{title}</h2>
          <button
            type="button"
            className="tlm-close"
            onClick={onClose}
            aria-label="Close"
          >
            <X size={18} />
          </button>
        </div>
        {description && <div className="tlm-description">{description}</div>}
        <div className="tlm-list">
          {tools.length === 0 ? (
            <div className="tlm-empty">No tools in this extension.</div>
          ) : (
            tools.map((tool, idx) => {
              const isChecked = editTools
                ? editTools.includes(tool.name)
                : false;
              const isApproved = toolApprovals
                ? toolApprovals.includes(tool.name)
                : false;
              return (
                <div
                  key={tool.name || `tool-${idx}`}
                  className={`tlm-tool-row${isChecked ? ' tlm-tool-row--checked' : ''}`}
                  onClick={() => {
                    if (onToolToggle) onToolToggle(tool.name);
                  }}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if ((e.key === 'Enter' || e.key === ' ') && onToolToggle) {
                      e.preventDefault();
                      onToolToggle(tool.name);
                    }
                  }}
                >
                  {editTools !== undefined && onToolToggle ? (
                    <label
                      className="tlm-tool-checkbox-label"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <input
                        type="checkbox"
                        className="tlm-tool-checkbox"
                        checked={isChecked}
                        onChange={() => onToolToggle(tool.name)}
                      />
                    </label>
                  ) : null}
                  <div className="tlm-tool-info">
                    <div className="tlm-tool-name">{tool.label}</div>
                    <div className="tlm-tool-desc">
                      {tool.descriptionForHuman ?? tool.description}
                    </div>
                    {(tool.displayType === 'projector' ||
                      tool.displayType === 'image' ||
                      tool.tags?.includes('input') ||
                      tool.tags?.includes('sources')) && (
                      <div className="tlm-tool-tags">
                        {tool.tags?.includes('input') && (
                          <span className="tlm-tool-badge tlm-tool-badge--input">
                            Requires User Input
                          </span>
                        )}
                        {(tool.displayType === 'projector' ||
                          tool.displayType === 'image') && (
                          <span className="tlm-tool-badge tlm-tool-badge--image">
                            Displays Image
                          </span>
                        )}
                        {tool.tags?.includes('sources') && (
                          <span className="tlm-tool-badge tlm-tool-badge--sources">
                            {tool.tags?.includes('top_source')
                              ? 'Adds Top Sources'
                              : 'Adds Sources'}
                          </span>
                        )}
                        {tool.displayType === 'projector' && (
                          <div className="tlm-tool-tags-row">
                            <span className="tlm-tool-badge tlm-tool-badge--vision">
                              Requires vision model
                            </span>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                  {isChecked && onApprovalToggle && (
                    // Third state of an enabled tool: run freely, or only after
                    // the user has seen the call and said yes.
                    <button
                      type="button"
                      className={`tlm-tool-approval${
                        isApproved ? ' tlm-tool-approval--on' : ''
                      }`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onApprovalToggle(tool.name);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          e.stopPropagation();
                          onApprovalToggle(tool.name);
                        }
                      }}
                      aria-pressed={isApproved}
                      title={
                        isApproved
                          ? 'Asks you to approve every call to this tool. Click to let it run on its own.'
                          : 'Let this tool run on its own. Click to approve each call yourself.'
                      }
                    >
                      <Shield size={12} />
                      {isApproved ? 'Approval required' : 'Runs freely'}
                    </button>
                  )}
                </div>
              );
            })
          )}
        </div>
        {onApprovalToggle && (
          <div className="tlm-note">
            <Shield size={13} />
            <span>
              An enabled tool shows how it runs: <strong>Runs freely</strong> or{' '}
              <strong>Approval required</strong>. Approval shows you the call —
              tool and arguments — before anything runs, and the AI is told what
              you refused.
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
