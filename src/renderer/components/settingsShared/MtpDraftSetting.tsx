import { Zap, ZapOff } from 'lucide-react';
import InfoTooltip from '../InfoTooltip';
import { MTP_DRAFT_TOOLTIP } from '../../utils/tooltipContent';
import '../styles/SharedSettings.css';

/**
 * The MTP draft switch, lifted out of the Draft Model page.
 *
 * It lives in settingsShared because two surfaces show it: the profile editor's
 * draft list (which offers every strategy) and the popup that appears when a
 * model refuses to load because it has no MTP heads (which offers this one,
 * because that is the only decision the failure can be arguing about).
 *
 * Deliberately narrower than the profile editor: it never picks a draft model
 * file, so the popup can write what it shows without any of the editor's
 * validation.
 */

export interface MtpDraftSettingProps {
  value: boolean;
  onChange: (value: boolean) => void;
  /** Tighter spacing for the popup, which has less room than the settings page. */
  // React 19 ignores defaultProps on function components, so this optional prop
  // simply stays undefined.
  // eslint-disable-next-line react/require-default-props
  compact?: boolean;
}

function mtpDraftHint(on: boolean): string {
  if (on)
    return "Drafts from the model's own MTP heads. If the file has none, the server will not start.";
  return 'No speculative drafting — the model writes one token at a time, and every model can do that.';
}

export default function MtpDraftSetting({
  value,
  onChange,
  compact,
}: MtpDraftSettingProps) {
  return (
    <div className={`ps-setting${compact ? ' ps-setting--compact' : ''}`}>
      <InfoTooltip
        content={MTP_DRAFT_TOOLTIP}
        side="bottom"
        hideIcon
        title="MTP Draft"
      >
        <div className="ps-setting__label">MTP Draft</div>
      </InfoTooltip>
      <div className="ps-tri-toggle">
        <InfoTooltip
          content="Draft with the model's Multi-Token Prediction heads."
          hideIcon
          title="On"
          className="ps-tri-btn-wrapper"
        >
          <button
            type="button"
            className={`ps-tri-btn${value ? ' ps-tri-btn--active' : ''}`}
            onClick={() => onChange(true)}
            aria-pressed={value}
          >
            <Zap size={16} />
            <span>On</span>
          </button>
        </InfoTooltip>
        <InfoTooltip
          content="Turn speculative drafting off for this profile."
          hideIcon
          title="Off"
          className="ps-tri-btn-wrapper"
        >
          <button
            type="button"
            className={`ps-tri-btn${!value ? ' ps-tri-btn--active' : ''}`}
            onClick={() => onChange(false)}
            aria-pressed={!value}
          >
            <ZapOff size={16} />
            <span>Off</span>
          </button>
        </InfoTooltip>
      </div>
      <div className="ps-setting__hint">{mtpDraftHint(value)}</div>
    </div>
  );
}
