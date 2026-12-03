// Indices refer to the immutable model output. Source quotes and routing metadata
// have no editable paths.
export function draftFields(kind, result) {
  const fields = [];
  const add = (index, row, key, label, limit = 4000, required = false) => {
    const value = row[key] ?? '';
    if (typeof value === 'string') fields.push({index, key, label, value, limit, required});
  };
  if (typeof result.summary === 'string') add(-1, result, 'summary', 'Summary', 4000);
  const items = (kind === 'daily' ? result.findings : result.items) || [];
  items.forEach((item, index) => {
    if (kind === 'rfi') {
      add(index, item, 'title', 'Task title', 160, true);
      add(index, item, 'requirement', 'Requirement', 4000, true);
      add(index, item, 'reason', 'Reason', 3000, true);
      if (item.action === 'already_answered') add(index, item, 'answer', 'Answer', 4000, true);
    } else if (kind === 'meeting') {
      const key = ['text','detail','description','requirement'].find(key => item[key]) || 'text';
      add(index, item, key, 'Note', 5000, true);
      if (item.title) add(index, item, 'title', 'Note title', 200, true);
      const choices = {decision:'Decision',action:'Action item',schedule:'Schedule',question:'Open question'};
      if (Object.hasOwn(choices,item.kind)) {
        fields.push({index,key:'kind',label:'Note type',value:item.kind,choices,required:true,limit:20});
      }
      add(index, item, 'owner', 'Owner', 300);
      add(index, item, item.deadline && !item.due ? 'deadline' : 'due', 'Due', 300);
    } else {
      add(index, item, 'title', 'Finding title', 200, true);
      add(index, item, 'observation', 'Observation', 8000, true);
      for (const [key,label] of [['consequence','Impact'],['action','Follow-up'],['owner','Owner'],['due','Due'],['uncertainty','Uncertainty']]) {
        add(index, item, key, label);
      }
    }
  });
  return fields;
}

export function applyDraftEdits(kind, original, edits) {
  const result = structuredClone(original);
  for (const {index,key,value} of edits) {
    const target = index === -1 ? result : (kind === 'daily' ? result.findings : result.items)[index];
    target[key] = value;
  }
  return result;
}
