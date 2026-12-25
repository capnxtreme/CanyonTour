import React from 'react';

interface RoadOverridesBarProps {
  avoidRoads: string[];
  onRemove: (road: string) => void;
  onClear: () => void;
}

/**
 * Active avoid-road chips shown above route options.
 */
const RoadOverridesBar: React.FC<RoadOverridesBarProps> = ({
  avoidRoads,
  onRemove,
  onClear,
}) => {
  if (avoidRoads.length === 0) return null;

  return (
    <div className="road-overrides-bar" aria-label="Avoided roads">
      <div className="road-overrides-label">Avoiding:</div>
      <div className="road-overrides-chips">
        {avoidRoads.map(road => (
          <button
            key={road}
            type="button"
            className="road-override-chip"
            onClick={() => onRemove(road)}
            title={`Stop avoiding ${road}`}
          >
            {road}
            <span aria-hidden="true"> ×</span>
          </button>
        ))}
        <button type="button" className="road-overrides-clear" onClick={onClear}>
          Clear all
        </button>
      </div>
    </div>
  );
};

export default RoadOverridesBar;
