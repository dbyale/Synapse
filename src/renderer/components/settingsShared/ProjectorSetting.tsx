import { ImagePlus, Trash2 } from 'lucide-react';
import InfoTooltip from '../InfoTooltip';
import { PROJECTOR_TOOLTIP } from '../../utils/tooltipContent';
import '../styles/SharedSettings.css';

/**
 * The profile's vision projector, reduced to the one decision a projector
 * mismatch can be argued about: keep loading it, or stop.
 *
 * Choosing to keep it is not a no-op — it is the answer the server just
 * disagreed with, and the popup has to let someone who knows better say so.
 * Choosing a *different* projector file is not offered here: that needs the
 * model browser, so the popup says where to find it instead of half-doing it.
 */

export interface ProjectorSettingProps {
  /** true keeps the projector on the profile, false removes it. */
  value: boolean;
  /** Filename to name in the hint, e.g. "mmproj-BF16.gguf". */
  projectorName: string;
  onChange: (value: boolean) => void;
  /** Tighter spacing for the popup, which has less room than the settings page. */
  // React 19 ignores defaultProps on function components, so this optional prop
  // simply stays undefined.
  // eslint-disable-next-line react/require-default-props
  compact?: boolean;
}

function projectorHint(value: boolean, projectorName: string): string {
  if (!projectorName)
    return 'No projector is set, so the model loads as text only.';
  if (value)
    return `Loads ${projectorName} as the vision projector, and lets the server decide whether it fits.`;
  return 'Loads the model with no projector — text only, and no image or video attachments.';
}

export default function ProjectorSetting({
  value,
  projectorName,
  onChange,
  compact,
}: ProjectorSettingProps) {
  return (
    <div className={`ps-setting${compact ? ' ps-setting--compact' : ''}`}>
      <InfoTooltip
        content={PROJECTOR_TOOLTIP}
        side="bottom"
        hideIcon
        title="Projector"
      >
        <div className="ps-setting__label">Projector</div>
      </InfoTooltip>
      <div className="ps-tri-toggle">
        <InfoTooltip
          content="Keep the projector on this profile."
          hideIcon
          title="Keep"
          className="ps-tri-btn-wrapper"
        >
          <button
            type="button"
            className={`ps-tri-btn${value ? ' ps-tri-btn--active' : ''}`}
            onClick={() => onChange(true)}
            aria-pressed={value}
          >
            <ImagePlus size={16} />
            <span>Keep</span>
          </button>
        </InfoTooltip>
        <InfoTooltip
          content="Remove the projector from this profile and load the model as text only."
          hideIcon
          title="Remove"
          className="ps-tri-btn-wrapper"
        >
          <button
            type="button"
            className={`ps-tri-btn${!value ? ' ps-tri-btn--active' : ''}`}
            onClick={() => onChange(false)}
            aria-pressed={!value}
          >
            <Trash2 size={16} />
            <span>Remove</span>
          </button>
        </InfoTooltip>
      </div>
      <div className="ps-setting__hint">
        {projectorHint(value, projectorName)}
      </div>
    </div>
  );
}
