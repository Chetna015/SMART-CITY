import { useNavigate } from "react-router-dom";
import BackButton from "../../../components/BackButton";

export default function DeptAdminNavbar() {
  const navigate = useNavigate();

  let deptUser = null;
  try {
    const raw = localStorage.getItem("deptUser");
    deptUser = raw ? JSON.parse(raw) : null;
  } catch {
    deptUser = null;
  }

  function handleLogout() {
    const ok = window.confirm("Are you sure you want to logout?");
    if (!ok) return;
    localStorage.removeItem("superAdminAuth");
    localStorage.removeItem("superAdminUser");
    localStorage.removeItem("citizenName");
    localStorage.removeItem("deptAuth");
    localStorage.removeItem("deptUser");
    localStorage.removeItem("userRole");
    navigate("/");
  }

  return (
    <div className="bg-[var(--white)] px-8 py-4 flex justify-between items-center border-b border-[var(--border)]">
      <div className="flex items-center gap-3">
        <BackButton fallbackTo="/dept/dashboard" />
        <h2 className="text-lg font-semibold text-[var(--primary-blue)]">
          {deptUser?.department_name || "Department Admin Dashboard"}
        </h2>
      </div>

      <button type="button" onClick={handleLogout} className="sa-btn">
        Logout
      </button>
    </div>
  );
}
