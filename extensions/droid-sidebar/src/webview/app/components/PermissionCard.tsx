import React from 'react';
import { ShieldAlert, Check, X, CheckCheck } from 'lucide-react';
import { PermissionRequestItem } from '../../../protocol/types';

interface Props {
  request: PermissionRequestItem;
  onRespond: (rpcId: string, decision: 'allow' | 'allow_always' | 'deny') => void;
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
        <button
          type="button"
          className="perm-btn perm-allow"
          onClick={() => onRespond(request.rpcId, 'allow')}
        >
          <Check size={13} />
          <span>允许</span>
        </button>
        <button
          type="button"
          className="perm-btn perm-always"
          onClick={() => onRespond(request.rpcId, 'allow_always')}
        >
          <CheckCheck size={13} />
          <span>始终允许</span>
        </button>
        <button
          type="button"
          className="perm-btn perm-deny"
          onClick={() => onRespond(request.rpcId, 'deny')}
        >
          <X size={13} />
          <span>拒绝</span>
        </button>
      </div>
    </div>
  );
};
