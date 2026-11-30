import React from 'react';
import { ShieldAlert, Check, X, CheckCheck } from 'lucide-react';
import { PermissionRequestItem } from '../../../protocol/types';

interface Props {
  request: PermissionRequestItem;
  onRespond: (rpcId: string, selectedOption: string) => void;
}

export const PermissionCard: React.FC<Props> = ({ request, onRespond }) => {
  return (
    <div className="permission-card">
      <div className="permission-header">
        <ShieldAlert size={15} className="permission-icon" />
        <span className="permission-title">{request.title || `请求权限: ${request.toolName}`}</span>
      </div>
      {request.detail && <pre className="permission-detail">{request.detail}</pre>}
      <div className="permission-actions">
        {request.options.map((opt) => (
          <button
            key={opt.value}
            type="button"
            className={`perm-btn ${
              opt.tone === 'primary'
                ? 'perm-allow'
                : opt.tone === 'danger'
                  ? 'perm-deny'
                  : 'perm-always'
            }`}
            onClick={() => onRespond(request.rpcId, opt.value)}
            title={opt.value}
          >
            {opt.tone === 'primary' ? (
              <Check size={13} />
            ) : opt.tone === 'danger' ? (
              <X size={13} />
            ) : (
              <CheckCheck size={13} />
            )}
            <span>{opt.label}</span>
          </button>
        ))}
      </div>
    </div>
  );
};
