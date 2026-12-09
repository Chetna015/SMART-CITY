import { useState, useEffect, useCallback } from "react";
import { useNavigate, Link } from "react-router-dom";
import DeptAdminLayout from "../components/DeptAdminLayout";
import HotspotClusterMap from "../../../components/HotspotClusterMap";
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  Tooltip,
  Cell,
  CartesianGrid
} from "recharts";
import { MapPin, ArrowRight, RefreshCw } from "lucide-react";
import { getIssues } from "../../../services/api";

export default function DeptDashboard() {
  const navigate = useNavigate();

  const [departmentName, setDepartmentName] = useState("");
  const [deptId, setDeptId] = useState(null);
  const [issues, setIssues] = useState([]);
  const [loading, setLoading] = useState(true);

  const loadData = useCallback(async (targetDeptId) => {
    if (!targetDeptId) return;
    setLoading(true);
    try {
      // Fetch issues for the logged-in admin's department
      const res = await getIssues({ department_id: targetDeptId });
      if (res.success && res.issues) {
        setIssues(res.issues);
      }
    } catch (err) {
      console.error(err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const ok = localStorage.getItem("deptAuth");
    const rawUser = localStorage.getItem("deptUser");
    let parsedUser = null;
    try {
      parsedUser = rawUser ? JSON.parse(rawUser) : null;
    } catch {
      parsedUser = null;
    }

    if (!ok || !parsedUser?.department_id) {
      navigate("/dept/login");
      return;
    }

    setDeptId(parsedUser.department_id);
    setDepartmentName(parsedUser.department_name || "Department Operations");
    loadData(parsedUser.department_id);
  }, [navigate, loadData]);

  const total = issues.length;
  const pending = issues.filter(i => i.status === 'pending').length;
  const inProgress = issues.filter(i => i.status === 'in-progress' || i.status === 'accepted').length;
  const resolved = issues.filter(i => i.status === 'resolved').length;

  const stats = [
    { label: "Total Assigned", value: total, sub: "All time received" },
    { label: "Pending Triage", value: pending, sub: "Require action", color: "text-amber-600" },
    { label: "Action In-Progress", value: inProgress, sub: "Field crew dispatched", color: "text-blue-600" },
    { label: "Successfully Resolved", value: resolved, sub: "Closed reports", color: "text-green-700" },
  ];

  // Prepare chart data
  const chartData = [
    { status: "Pending", count: pending, color: "#f59e0b" },
    { status: "In-Progress", count: inProgress, color: "#2563eb" },
    { status: "Resolved", count: resolved, color: "#16a34a" }
  ];

  return (
    <DeptAdminLayout>
      <div className="p-6 sm:p-8 space-y-6">
        {/* HEADER */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between pb-4 border-b border-gray-200 gap-4">
          <div>
            <span className="text-xs font-bold text-green-700 bg-green-50 px-2.5 py-1 border border-green-200 uppercase">
              Department Command Center
            </span>
            <h1 className="text-3xl font-bold text-gray-900 mt-2">
              {departmentName}
            </h1>
            <p className="text-sm text-gray-500 mt-1">
              Field operations dispatch, SLA tracking, and GIS live complaint monitoring.
            </p>
          </div>

          <div className="flex items-center gap-3">
            <button onClick={() => loadData(deptId)} disabled={loading} className="sa-btn secondary px-3 py-2 text-xs flex items-center gap-1">
              <RefreshCw size={14} className={loading ? "animate-spin" : ""} /> {loading ? "Loading..." : "Refresh"}
            </button>
            <Link to="/dept/issues" className="sa-btn px-4 py-2 text-sm font-semibold flex items-center gap-2">
              Manage Incident Queue <ArrowRight size={16} />
            </Link>
          </div>
        </div>

        {/* STATS OVERVIEW */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          {stats.map((s, i) => (
            <div key={i} className="sa-card p-5">
              <span className="text-xs text-gray-500 font-medium block">{s.label}</span>
              <h2 className={`text-3xl font-extrabold mt-2 ${s.color || 'text-gray-900'}`}>{s.value}</h2>
              <span className="text-[11px] text-gray-400 mt-1 block">{s.sub}</span>
            </div>
          ))}
        </div>

        {/* MAP & CHART GRID (Image 0 & Image 1 requirements) */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          {/* LEAFLET GIS MAP */}
          <div className="lg:col-span-2 sa-card p-6">
            <div className="flex items-center justify-between mb-4">
              <div>
                <h3 className="font-bold text-gray-900 text-lg flex items-center gap-2">
                  <MapPin size={18} className="text-green-700" /> Department Ward Hotspots
                </h3>
                <p className="text-xs text-gray-500 mt-0.5">
                  Interactive GIS map with field report locations and status markers.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-3 text-xs text-gray-600">
                <span className="flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 inline-block bg-red-600"></span> Distinct Dot Colors = Individual Reports
                </span>
                <span className="flex items-center gap-1.5">
                  <span className="px-1.5 py-0.5 text-[10px] font-bold bg-red-700 text-white">N</span> Cluster Count at Same Spot
                </span>
              </div>
            </div>

            <HotspotClusterMap issues={issues} heightClass="h-[340px]" />
          </div>

          {/* STATUS WORKLOAD CHART */}
          <div className="sa-card p-6 flex flex-col justify-between">
            <div>
              <h3 className="font-bold text-gray-900 text-lg mb-1">
                Resolution Workload
              </h3>
              <p className="text-xs text-gray-500 mb-6">
                Active status distribution in this department's pipeline.
              </p>

              <div className="h-[220px]">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={chartData}>
                    <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#e5e7eb" />
                    <XAxis dataKey="status" stroke="#6b7280" fontSize={11} />
                    <YAxis stroke="#6b7280" fontSize={11} allowDecimals={false} />
                    <Tooltip />
                    <Bar dataKey="count">
                      {chartData.map((entry, index) => (
                        <Cell key={`cell-${index}`} fill={entry.color} />
                      ))}
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </div>

            <div className="pt-4 border-t border-gray-100">
              <Link
                to="/dept/issues"
                className="w-full sa-btn justify-center text-xs font-semibold py-2.5"
              >
                Open Incident Queue
              </Link>
            </div>
          </div>
        </div>
      </div>
    </DeptAdminLayout>
  );
}
