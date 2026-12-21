// Who may do what in Finance. Roles are the admin's staff roles (utils/staffRoles.ts,
// stored in qe_staff.role); an admin with no staff row counts as 'admin'.
// The backend checks these on every route; the admin hides what a role cannot use.
import type { StaffRoleName } from '../utils/staffRoles.js'

export type FinancePermission =
  | 'finance:view'              // company money: balances, ledger, receivables, reports
  | 'finance:expenses:own'      // record your own expenses and claims, see their status
  | 'finance:expenses:approve'  // approve or reject expenses; change or void anyone's
  | 'finance:payments:record'   // record client payments, match them, refunds, credit notes, pay bills and claims
  | 'finance:transfer'          // move money between the company's accounts
  | 'finance:journal'           // hand-made entries, reversals, owner money in and out
  | 'finance:rates'             // add exchange rates
  | 'finance:accounts:manage'   // money accounts, categories, who may use an account
  | 'finance:projects:read'     // project money: budget, costs, profit
  | 'finance:projects:manage'   // project details and budgets
  | 'finance:projects:close'    // close and reopen a project's finances
  | 'finance:periods:lock'      // lock and reopen months
  | 'finance:settings'          // approval limits, payment channels, sync start
  | 'finance:export'
  | 'finance:audit'
  | 'finance:earnings:own'      // see your own pay statement, log your own work
  | 'finance:work:manage'       // assign and record work for anyone
  | 'finance:pay:approve'       // approve pay for work, and payouts
  | 'finance:people:manage'     // finance profiles, kinds of work, default rates

const STAFF: StaffRoleName[] = ['admin', 'operations', 'sales', 'finance', 'capture', 'editor', 'developer']

export const FINANCE_PERMISSIONS: Record<FinancePermission, StaffRoleName[]> = {
  'finance:view': ['admin', 'finance'],
  'finance:expenses:own': STAFF,
  'finance:expenses:approve': ['admin', 'finance'],
  'finance:payments:record': ['admin', 'finance'],
  'finance:transfer': ['admin', 'finance'],
  'finance:journal': ['admin', 'finance'],
  'finance:rates': ['admin', 'finance'],
  'finance:accounts:manage': ['admin'],
  'finance:projects:read': ['admin', 'finance', 'operations'],
  'finance:projects:manage': ['admin', 'finance', 'operations'],
  'finance:projects:close': ['admin', 'finance'],
  'finance:periods:lock': ['admin'],
  'finance:settings': ['admin'],
  'finance:export': ['admin', 'finance'],
  'finance:audit': ['admin', 'finance'],
  'finance:earnings:own': STAFF,
  'finance:work:manage': ['admin', 'finance', 'operations'],
  'finance:pay:approve': ['admin', 'finance'],
  'finance:people:manage': ['admin', 'finance'],
}

export function financePermissionsOf(role: StaffRoleName | null): FinancePermission[] {
  if (!role) return []
  return (Object.keys(FINANCE_PERMISSIONS) as FinancePermission[]).filter(p => FINANCE_PERMISSIONS[p].includes(role))
}
