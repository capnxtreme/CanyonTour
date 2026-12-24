import React, { useState } from 'react';
import { SavedRoute } from '../utils/savedRoutes';

interface SavedRoutesPanelProps {
  savedRoutes: SavedRoute[];
  onLoad: (route: SavedRoute) => void;
  onRename: (id: string, name: string) => void;
  onDelete: (id: string) => void;
}

const SavedRoutesPanel: React.FC<SavedRoutesPanelProps> = ({ savedRoutes, onLoad, onRename, onDelete }) => {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState('');

  if (savedRoutes.length === 0) return null;

  const startEditing = (route: SavedRoute) => {
    setEditingId(route.id);
    setEditingName(route.name);
  };

  const commitEditing = () => {
    if (editingId && editingName.trim()) {
      onRename(editingId, editingName);
    }
    setEditingId(null);
  };

  return (
    <section className="panel">
      <h2 className="text-lg font-semibold text-slate-900 m-0 mb-3">Saved routes</h2>
      <div className="space-y-2">
        {savedRoutes.map(route => (
          <div key={route.id} className="flex items-center justify-between bg-slate-50 border border-slate-200 rounded-md p-3">
            <div className="flex-1 min-w-0">
              {editingId === route.id ? (
                <input
                  type="text"
                  value={editingName}
                  onChange={(e) => setEditingName(e.target.value)}
                  onBlur={commitEditing}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') commitEditing();
                    if (e.key === 'Escape') setEditingId(null);
                  }}
                  autoFocus
                  className="w-full px-2 py-1 border border-blue-400 rounded-md text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                />
              ) : (
                <div className="font-medium text-slate-800 truncate">{route.name}</div>
              )}
              <div className="text-xs text-slate-500 truncate">
                {route.start} → {route.end} · {route.waypointLocations.length}{' '}
                {route.waypointLocations.length === 1 ? 'waypoint' : 'waypoints'} ·{' '}
                {new Date(route.savedAt).toLocaleDateString()}
              </div>
            </div>
            <div className="flex items-center gap-2 ml-3 shrink-0">
              <button
                type="button"
                onClick={() => startEditing(route)}
                title="Rename"
                className="px-2 py-1 bg-slate-200 text-slate-700 text-sm rounded-md hover:bg-slate-300 transition-colors"
              >
                Rename
              </button>
              <button
                type="button"
                onClick={() => onLoad(route)}
                className="px-3 py-1 bg-blue-600 text-white text-sm rounded-md hover:bg-blue-700 transition-colors"
              >
                Load
              </button>
              <button
                type="button"
                onClick={() => onDelete(route.id)}
                className="px-3 py-1 bg-red-500 text-white text-sm rounded-md hover:bg-red-600 transition-colors"
              >
                Delete
              </button>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
};

export default SavedRoutesPanel;
