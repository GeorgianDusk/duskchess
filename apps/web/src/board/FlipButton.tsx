import { Icon } from "../components/icons";

export const FlipButton = ({ onFlip }: { onFlip: () => void }) => (
  <button type="button" className="icon-button" aria-label="Flip board" title="Flip board" onClick={onFlip}>
    <Icon name="flip" />
  </button>
);
