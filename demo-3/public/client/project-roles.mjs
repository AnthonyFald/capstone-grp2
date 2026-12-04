export const roleLabels = {
  gc_manager:'GC manager', gc_supervisor:'GC supervisor', gc_employee:'GC general employee',
  sub_lead:'Subcontractor lead', sub_field:'Subcontractor field employee',
  architect_lead:'Project architect', architect_designer:'Architectural team member'
};

export const trades = {
  electrician:'Electrician', plumber:'Plumber', hvac:'HVAC technician', carpenter:'Carpenter',
  concrete:'Concrete contractor', steel:'Steel erector', drywall:'Drywall installer',
  roofer:'Roofer', painter:'Painter', fire_protection:'Fire protection contractor'
};

export const accessRoles = {...roleLabels,...trades};
export function accessRole(baseRole, trade) {
  if (baseRole !== 'sub_field') return baseRole;
  return Object.keys(trades).find(key => trades[key] === trade) || baseRole;
}
