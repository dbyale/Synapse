import { Search, ImagePlus, Type } from 'lucide-react';
import InfoTooltip from '../InfoTooltip';
import {
  EXTERNAL_VISION_TOOLTIP,
  EXTERNAL_VISION_AUTO_TOOLTIP,
  EXTERNAL_VISION_ON_TOOLTIP,
  EXTERNAL_VISION_OFF_TOOLTIP,
} from '../../utils/tooltipContent';
import '../styles/SharedSettings.css';

/**
 * The Image Input setting for an external-server profile: Auto (ask the server
 * when it loads) or a hard override either way.
 *
 * It lives here rather than inline in the profile editor because two surfaces
 * render it — the Server Settings page and the popup that appears when a chat
 * refuses an image — and both have to offer exactly the same three choices.
 * undefined is a real value: it means Auto, so the control never "clears" to a
 * blank, it selects Auto.
 */

export interface ExternalVisionSettingProps {
  value: boolean | undefined;
  onChange: (value: boolean | undefined) => void;
  /** Tighter spacing for the popup, which has less room than the settings page. */
  // React 19 ignores defaultProps on function components, so this optional prop
  // simply stays undefined.
  // eslint-disable-next-line react/require-default-props
  compact?: boolean;
}

// The one-line explanation under the buttons. A function rather than a ternary
// chain so each answer reads as its own sentence.
function externalVisionHint(vision: boolean | undefined): string {
  if (vision === true)
    return 'Always allows attaching images and videos, whatever the server reports.';
  if (vision === false)
    return 'Never allows attaching images or videos — documents only.';
  return 'Asks the server what it can see when the profile loads. A server that reports nothing is treated as text-only.';
}

const OPTIONS: {
  value: boolean | undefined;
  label: string;
  icon: typeof Search;
  tooltip: string[];
}[] = [
  {
    value: undefined,
    label: 'Auto',
    icon: Search,
    tooltip: EXTERNAL_VISION_AUTO_TOOLTIP,
  },
  {
    value: true,
    label: 'Images',
    icon: ImagePlus,
    tooltip: EXTERNAL_VISION_ON_TOOLTIP,
  },
  {
    value: false,
    label: 'Text only',
    icon: Type,
    tooltip: EXTERNAL_VISION_OFF_TOOLTIP,
  },
];

export default function ExternalVisionSetting({
  value,
  onChange,
  compact,
}: ExternalVisionSettingProps) {
  return (
    <div className={`ps-setting${compact ? ' ps-setting--compact' : ''}`}>
      <InfoTooltip
        content={EXTERNAL_VISION_TOOLTIP}
        side="bottom"
        hideIcon
        title="Image Input"
      >
        <div className="ps-setting__label">Image Input</div>
      </InfoTooltip>
      <div className="ps-tri-toggle">
        {OPTIONS.map((option) => (
          <InfoTooltip
            key={option.label}
            content={option.tooltip}
            hideIcon
            title={option.label}
            className="ps-tri-btn-wrapper"
          >
            <button
              type="button"
              className={`ps-tri-btn${
                value === option.value ? ' ps-tri-btn--active' : ''
              }`}
              onClick={() => onChange(option.value)}
              aria-pressed={value === option.value}
            >
              <option.icon size={16} />
              <span>{option.label}</span>
            </button>
          </InfoTooltip>
        ))}
      </div>
      <div className="ps-setting__hint">{externalVisionHint(value)}</div>
    </div>
  );
}
