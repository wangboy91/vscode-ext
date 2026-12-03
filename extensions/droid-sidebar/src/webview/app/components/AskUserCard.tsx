import React, { useState } from 'react';
import { HelpCircle, Send, X } from 'lucide-react';
import { AskUserAnswer, AskUserRequestItem } from '../../../protocol/types';

interface Props {
  request: AskUserRequestItem;
  onRespond: (rpcId: string, cancelled: boolean, answers: AskUserAnswer[]) => void;
}

export const AskUserCard: React.FC<Props> = ({ request, onRespond }) => {
  const [selected, setSelected] = useState<Record<number, string[]>>(() => {
    const init: Record<number, string[]> = {};
    for (const q of request.questions) {
      if (q.options.length > 0 && !q.multiSelect) {
        init[q.index] = [q.options[0]];
      } else {
        init[q.index] = [];
      }
    }
    return init;
  });

  const [customText, setCustomText] = useState<Record<number, string>>({});

  const toggleOption = (qIndex: number, opt: string, multi?: boolean) => {
    setSelected((prev) => {
      const curr = prev[qIndex] || [];
      if (multi) {
        return {
          ...prev,
          [qIndex]: curr.includes(opt) ? curr.filter((x) => x !== opt) : [...curr, opt],
        };
      }
      return { ...prev, [qIndex]: [opt] };
    });
    // Clear custom input when user picks a preset option in single-select
    if (!multi) {
      setCustomText((prev) => ({ ...prev, [qIndex]: '' }));
    }
  };

  const handleSubmit = () => {
    const answers: AskUserAnswer[] = request.questions.map((q) => {
      const custom = (customText[q.index] || '').trim();
      const chosen = selected[q.index] || [];
      let answer = '';
      if (q.multiSelect) {
        const all = [...chosen, ...(custom ? [custom] : [])];
        answer = all.join(', ');
      } else {
        answer = custom || chosen[0] || '';
      }
      return {
        index: q.index,
        topic: q.topic,
        question: q.question,
        answer,
      };
    });
    onRespond(request.rpcId, false, answers);
  };

  const canSubmit = request.questions.every((q) => {
    const custom = (customText[q.index] || '').trim();
    const chosen = selected[q.index] || [];
    return custom.length > 0 || chosen.length > 0;
  });

  return (
    <div className="askuser-card">
      <div className="askuser-header">
        <HelpCircle size={15} className="askuser-icon" />
        <span className="askuser-title">Droid 需要你确认以下问题</span>
      </div>

      <div className="askuser-questions">
        {request.questions.map((q) => {
          const chosen = selected[q.index] || [];
          const custom = customText[q.index] || '';
          return (
            <div key={q.index} className="askuser-question-block">
              <div className="askuser-question-title">
                {q.topic && <span className="askuser-topic">{q.topic}</span>}
                <span>{q.question}</span>
              </div>

              {q.options.length > 0 && (
                <div className="askuser-options">
                  {q.options.map((opt, idx) => {
                    const isChecked = chosen.includes(opt) && (!custom || q.multiSelect);
                    const desc = q.optionDescriptions?.[idx];
                    return (
                      <button
                        key={opt}
                        type="button"
                        className={`askuser-option-btn ${isChecked ? 'is-selected' : ''}`}
                        onClick={() => toggleOption(q.index, opt, q.multiSelect)}
                      >
                        <span className="askuser-option-label">{opt}</span>
                        {desc && <span className="askuser-option-desc">{desc}</span>}
                      </button>
                    );
                  })}
                </div>
              )}

              <input
                type="text"
                className="askuser-custom-input"
                placeholder="或输入自定义回答..."
                value={custom}
                onChange={(e) =>
                  setCustomText((prev) => ({ ...prev, [q.index]: e.target.value }))
                }
              />
            </div>
          );
        })}
      </div>

      <div className="askuser-actions">
        <button
          type="button"
          className="perm-btn perm-allow"
          disabled={!canSubmit}
          onClick={handleSubmit}
        >
          <Send size={12} />
          <span>提交回答</span>
        </button>
        <button
          type="button"
          className="perm-btn perm-deny"
          onClick={() => onRespond(request.rpcId, true, [])}
        >
          <X size={13} />
          <span>取消</span>
        </button>
      </div>
    </div>
  );
};
