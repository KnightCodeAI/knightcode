// The icons Bots draws, named after the Lucide icons they replace. Pika's free set covers what it can (pika.ts);
// the rest are drawn here in Pika's language: 2px round strokes, squircle corners, soft arrowheads and chevrons.
import { createIcon } from "./Icon.tsx";
import * as pika from "./pika.ts";

export { createIcon, type IconComponent, type IconPaths, type IconProps } from "./Icon.tsx";
export * as pika from "./pika.ts";

export const Activity = createIcon("Activity", [
	"M2.5 12L4.8 12Q6 12 6.446 10.886L8.554 5.614Q9 4.5 9.446 5.614L14.554 18.386Q15 19.5 15.446 18.386L17.554 13.114Q18 12 19.2 12L21.5 12",
]);
export const AlignCenter = createIcon("AlignCenter", ["M4 6h16M7 12h10M5.5 18h13"]);
export const AlignLeft = createIcon("AlignLeft", ["M4 6h16M4 12h10M4 18h13"]);
export const AlignRight = createIcon("AlignRight", ["M4 6h16M10 12h10M7 18h13"]);
export const AppWindow = createIcon("AppWindow", [
	"M6.8 4L17.2 4C18.88 4 19.72 4 20.362 4.327A3 3 0 0 1 21.673 5.638C22 6.28 22 7.12 22 8.8L22 15.2C22 16.88 22 17.72 21.673 18.362A3 3 0 0 1 20.362 19.673C19.72 20 18.88 20 17.2 20L6.8 20C5.12 20 4.28 20 3.638 19.673A3 3 0 0 1 2.327 18.362C2 17.72 2 16.88 2 15.2L2 8.8C2 7.12 2 6.28 2.327 5.638A3 3 0 0 1 3.638 4.327C4.28 4 5.12 4 6.8 4Z",
	"M2 9h20",
	"M5.5 6.5h.01",
	"M8.5 6.5h.01",
]);
export const Archive = createIcon("Archive", [
	"M4.9 3.5L19.1 3.5C19.94 3.5 20.36 3.5 20.681 3.664A1.5 1.5 0 0 1 21.337 4.319C21.5 4.64 21.5 5.06 21.5 5.9L21.5 5.6C21.5 6.44 21.5 6.86 21.337 7.181A1.5 1.5 0 0 1 20.681 7.837C20.36 8 19.94 8 19.1 8L4.9 8C4.06 8 3.64 8 3.319 7.837A1.5 1.5 0 0 1 2.664 7.181C2.5 6.86 2.5 6.44 2.5 5.6L2.5 5.9C2.5 5.06 2.5 4.64 2.664 4.319A1.5 1.5 0 0 1 3.319 3.664C3.64 3.5 4.06 3.5 4.9 3.5Z",
	"M4 8L4 14.9C4 16.86 4 17.84 4.382 18.589A3.5 3.5 0 0 0 5.911 20.119C6.66 20.5 7.64 20.5 9.6 20.5L14.4 20.5C16.36 20.5 17.34 20.5 18.089 20.119A3.5 3.5 0 0 0 19.619 18.589C20 17.84 20 16.86 20 14.9L20 8",
	"M10 12h4",
]);
export const ArrowDown = createIcon("ArrowDown", pika.ArrowDownIcon);
export const ArrowDownToLine = createIcon("ArrowDownToLine", pika.DownloadBarDownIcon);
export const ArrowLeftRight = createIcon("ArrowLeftRight", [
	"M4 8h15.5",
	"M16.502 11.6A18.12 18.12 -90 0 0 19.874 8.356C19.958 8.252 20 8.126 20 8M16.502 4.4A18.12 18.12 -90 0 1 19.874 7.644A0.57 0.57 -90 0 1 20 8",
	"M20 16H4.5",
	"M7.498 12.4A18.12 18.12 90 0 0 4.126 15.644C4.042 15.748 4 15.874 4 16M7.498 19.6A18.12 18.12 90 0 1 4.126 16.356A0.57 0.57 90 0 1 4 16",
]);
export const ArrowUp = createIcon("ArrowUp", pika.ArrowUpIcon);
export const ArrowUpRight = createIcon("ArrowUpRight", [
	"M18 11.214C18.262 9.581 18.31 7.929 18.142 6.3A0.5 0.5 0 0 0 18 6M18 6A0.5 0.5 0 0 0 17.699 5.857A18.8 18.8 0 0 0 12.786 5.999",
	"M18 6 6 18",
]);
export const AtSign = createIcon("AtSign", pika.AtMarkIcon);
export const BadgeCheck = createIcon("BadgeCheck", [
	"M10.45 3.458Q12 2.4 13.55 3.458Q15.1 4.517 16.944 4.864Q18.788 5.212 19.136 7.056Q19.483 8.9 20.542 10.45Q21.6 12 20.542 13.55Q19.483 15.1 19.136 16.944Q18.788 18.788 16.944 19.136Q15.1 19.483 13.55 20.542Q12 21.6 10.45 20.542Q8.9 19.483 7.056 19.136Q5.212 18.788 4.864 16.944Q4.517 15.1 3.458 13.55Q2.4 12 3.458 10.45Q4.517 8.9 4.864 7.056Q5.212 5.212 7.056 4.864Q8.9 4.517 10.45 3.458Z",
	"M8.325 12.539L10.783 14.994A15.75 15.75 0 0 1 15.57 9.811L15.676 9.738",
]);
export const BarChart3 = createIcon("BarChart3", pika.GraphBarLineIcon);
export const Blocks = createIcon("Blocks", [
	"M7 13L7 13C8.4 13 9.1 13 9.635 13.273A2.5 2.5 0 0 1 10.728 14.365C11 14.9 11 15.6 11 17L11 17C11 18.4 11 19.1 10.728 19.635A2.5 2.5 0 0 1 9.635 20.728C9.1 21 8.4 21 7 21L7 21C5.6 21 4.9 21 4.365 20.728A2.5 2.5 0 0 1 3.273 19.635C3 19.1 3 18.4 3 17L3 17C3 15.6 3 14.9 3.273 14.365A2.5 2.5 0 0 1 4.365 13.273C4.9 13 5.6 13 7 13Z",
	"M17 13L17 13C18.4 13 19.1 13 19.635 13.273A2.5 2.5 0 0 1 20.728 14.365C21 14.9 21 15.6 21 17L21 17C21 18.4 21 19.1 20.728 19.635A2.5 2.5 0 0 1 19.635 20.728C19.1 21 18.4 21 17 21L17 21C15.6 21 14.9 21 14.365 20.728A2.5 2.5 0 0 1 13.273 19.635C13 19.1 13 18.4 13 17L13 17C13 15.6 13 14.9 13.273 14.365A2.5 2.5 0 0 1 14.365 13.273C14.9 13 15.6 13 17 13Z",
	"M7 3L7 3C8.4 3 9.1 3 9.635 3.273A2.5 2.5 0 0 1 10.728 4.365C11 4.9 11 5.6 11 7L11 7C11 8.4 11 9.1 10.728 9.635A2.5 2.5 0 0 1 9.635 10.728C9.1 11 8.4 11 7 11L7 11C5.6 11 4.9 11 4.365 10.728A2.5 2.5 0 0 1 3.273 9.635C3 9.1 3 8.4 3 7L3 7C3 5.6 3 4.9 3.273 4.365A2.5 2.5 0 0 1 4.365 3.273C4.9 3 5.6 3 7 3Z",
	"M18 2L18 2C19.4 2 20.1 2 20.635 2.273A2.5 2.5 0 0 1 21.728 3.365C22 3.9 22 4.6 22 6L22 6C22 7.4 22 8.1 21.728 8.635A2.5 2.5 0 0 1 20.635 9.728C20.1 10 19.4 10 18 10L18 10C16.6 10 15.9 10 15.365 9.728A2.5 2.5 0 0 1 14.273 8.635C14 8.1 14 7.4 14 6L14 6C14 4.6 14 3.9 14.273 3.365A2.5 2.5 0 0 1 15.365 2.273C15.9 2 16.6 2 18 2Z",
]);
export const Bold = createIcon("Bold", [
	"M7 12h6.5a4 4 0 0 0 0-8H8a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h6.5a4 4 0 0 0 0-8H7",
]);
export const BookOpen = createIcon("BookOpen", [
	"M12 6.5C12 5 9.3 4 6 4H4.6c-.56 0-.84 0-1.054.109a1 1 0 0 0-.437.437C3 4.76 3 5.04 3 5.6v10.8c0 .56 0 .84.109 1.054a1 1 0 0 0 .437.437C3.76 18 4.04 18 4.6 18H6c3.3 0 6 1.3 6 3m0-14.5V21m0-14.5C12 5 14.7 4 18 4h1.4c.56 0 .84 0 1.054.109a1 1 0 0 1 .437.437C21 4.76 21 5.04 21 5.6v10.8c0 .56 0 .84-.109 1.054a1 1 0 0 1-.437.437C20.24 18 19.96 18 19.4 18H18c-3.3 0-6 1.3-6 3",
]);
export const Building2 = createIcon("Building2", pika.BuildingApartmentTwoIcon);
export const CalendarClock = createIcon("CalendarClock", [
	"M11 21.5L9.4 21.5C7.16 21.5 6.04 21.5 5.184 21.064A4 4 0 0 1 3.436 19.316C3 18.46 3 17.34 3 15.1L3 10.4C3 8.16 3 7.04 3.436 6.184A4 4 0 0 1 5.184 4.436C6.04 4 7.16 4 9.4 4L14.6 4C16.84 4 17.96 4 18.816 4.436A4 4 0 0 1 20.564 6.184C21 7.04 21 8.16 21 10.4L21 11",
	"M8 2v4M16 2v4M3 9.5h8",
	"M13 17.5a4.5 4.5 0 1 0 9 0 4.5 4.5 0 1 0 -9 0Z",
	"M17.5 15.5v2.2l1.4 1.1",
]);
export const Check = createIcon("Check", ["M5.35 13.575L9.798 18.017A28.5 28.5 0 0 1 18.46 8.638L18.652 8.507"]);
export const ChevronDown = createIcon("ChevronDown", pika.ChevronDownIcon);
export const ChevronLeft = createIcon("ChevronLeft", pika.ChevronLeftIcon);
export const ChevronRight = createIcon("ChevronRight", pika.ChevronRightIcon);
export const ChevronsUpDown = createIcon("ChevronsUpDown", [
	"M15.8 8.299A19.38 19.38 -180 0 0 12.283 4.601C12.117 4.467 11.884 4.467 11.717 4.601A19.38 19.38 -180 0 0 8.2 8.299",
	"M8.2 15.701A19.38 19.38 0 0 0 11.717 19.399C11.883 19.533 12.116 19.533 12.283 19.399A19.38 19.38 0 0 0 15.8 15.701",
]);
export const Circle = createIcon("Circle", ["M2.85 12a9.15 9.15 0 1 0 18.3 0 9.15 9.15 0 1 0 -18.3 0Z"]);
export const CircleAlert = createIcon("CircleAlert", pika.AlertCircleIcon);
export const CircleCheck = createIcon("CircleCheck", pika.CheckTickCircleIcon);
export const CircleMinus = createIcon("CircleMinus", pika.MinusCircleIcon);
export const CircleX = createIcon("CircleX", pika.MultipleCrossCancelCircleIcon);
export const Code2 = createIcon("Code2", pika.CodeIcon);
export const Copy = createIcon("Copy", pika.CopyIcon);
export const CreditCard = createIcon("CreditCard", pika.CreditCardIcon);
export const Crosshair = createIcon("Crosshair", [
	"M19 12a7 7 0 1 1-14 0a7 7 0 1 1 14 0",
	"M12 2.5v4M12 17.5v4M2.5 12h4M17.5 12h4",
]);
export const Database = createIcon("Database", pika.DatabaseIcon);
export const Download = createIcon("Download", pika.DownloadDownIcon);
export const Eraser = createIcon("Eraser", pika.EraserLineIcon);
export const ExternalLink = createIcon("ExternalLink", pika.ExternalLinkSquareIcon);
export const Eye = createIcon("Eye", pika.EyeOnIcon);
export const File = createIcon("File", pika.FileIcon);
export const FileArchive = createIcon("FileArchive", [
	"M14 2.058V3.2c0 1.68 0 2.52.327 3.162a3 3 0 0 0 1.311 1.311C16.28 8 17.12 8 18.8 8h1.142M14 2.058C13.607 2 13.136 2 12.349 2H10.4c-2.24 0-3.36 0-4.216.436a4 4 0 0 0-1.748 1.748C4 5.04 4 6.16 4 8.4v7.2c0 2.24 0 3.36.436 4.216a4 4 0 0 0 1.748 1.748C7.04 22 8.16 22 10.4 22h3.2c2.24 0 3.36 0 4.216-.436a4 4 0 0 0 1.748-1.748C20 18.96 20 17.84 20 15.6V9.651c0-.787 0-1.257-.058-1.651M14 2.058q.143.02.277.053c.408.098.798.26 1.156.478.404.248.75.594 1.442 1.286l1.25 1.25c.692.692 1.038 1.038 1.286 1.442a4 4 0 0 1 .479 1.156q.031.134.052.277",
	"M10 6h.01",
	"M10 9h.01",
	"M10 12h.01",
	"M10.1 14.5L9.9 14.5C10.46 14.5 10.74 14.5 10.954 14.609A1 1 0 0 1 11.391 15.046C11.5 15.26 11.5 15.54 11.5 16.1L11.5 16.9C11.5 17.46 11.5 17.74 11.391 17.954A1 1 0 0 1 10.954 18.391C10.74 18.5 10.46 18.5 9.9 18.5L10.1 18.5C9.54 18.5 9.26 18.5 9.046 18.391A1 1 0 0 1 8.609 17.954C8.5 17.74 8.5 17.46 8.5 16.9L8.5 16.1C8.5 15.54 8.5 15.26 8.609 15.046A1 1 0 0 1 9.046 14.609C9.26 14.5 9.54 14.5 10.1 14.5Z",
]);
export const FileCode2 = createIcon("FileCode2", [
	"M14 2.058V3.2c0 1.68 0 2.52.327 3.162a3 3 0 0 0 1.311 1.311C16.28 8 17.12 8 18.8 8h1.142M14 2.058C13.607 2 13.136 2 12.349 2H10.4c-2.24 0-3.36 0-4.216.436a4 4 0 0 0-1.748 1.748C4 5.04 4 6.16 4 8.4v7.2c0 2.24 0 3.36.436 4.216a4 4 0 0 0 1.748 1.748C7.04 22 8.16 22 10.4 22h3.2c2.24 0 3.36 0 4.216-.436a4 4 0 0 0 1.748-1.748C20 18.96 20 17.84 20 15.6V9.651c0-.787 0-1.257-.058-1.651M14 2.058q.143.02.277.053c.408.098.798.26 1.156.478.404.248.75.594 1.442 1.286l1.25 1.25c.692.692 1.038 1.038 1.286 1.442a4 4 0 0 1 .479 1.156q.031.134.052.277",
	"M11.099 12.2A14.28 14.28 90 0 0 8.374 14.791C8.276 14.914 8.276 15.085 8.374 15.209A14.28 14.28 90 0 0 11.099 17.8",
	"M12.901 17.8A14.28 14.28 -90 0 0 15.626 15.209C15.725 15.086 15.725 14.915 15.626 14.791A14.28 14.28 -90 0 0 12.901 12.2",
]);
export const FilePlus2 = createIcon("FilePlus2", [
	"M14 2.058V3.2c0 1.68 0 2.52.327 3.162a3 3 0 0 0 1.311 1.311C16.28 8 17.12 8 18.8 8h1.142M14 2.058C13.607 2 13.136 2 12.349 2H10.4c-2.24 0-3.36 0-4.216.436a4 4 0 0 0-1.748 1.748C4 5.04 4 6.16 4 8.4v7.2c0 2.24 0 3.36.436 4.216a4 4 0 0 0 1.748 1.748C7.04 22 8.16 22 10.4 22h3.2c2.24 0 3.36 0 4.216-.436a4 4 0 0 0 1.748-1.748C20 18.96 20 17.84 20 15.6V9.651c0-.787 0-1.257-.058-1.651M14 2.058q.143.02.277.053c.408.098.798.26 1.156.478.404.248.75.594 1.442 1.286l1.25 1.25c.692.692 1.038 1.038 1.286 1.442a4 4 0 0 1 .479 1.156q.031.134.052.277",
	"M12 11.5v6M9 14.5h6",
]);
export const FileText = createIcon("FileText", [
	"M14 2.058V3.2c0 1.68 0 2.52.327 3.162a3 3 0 0 0 1.311 1.311C16.28 8 17.12 8 18.8 8h1.142M14 2.058C13.607 2 13.136 2 12.349 2H10.4c-2.24 0-3.36 0-4.216.436a4 4 0 0 0-1.748 1.748C4 5.04 4 6.16 4 8.4v7.2c0 2.24 0 3.36.436 4.216a4 4 0 0 0 1.748 1.748C7.04 22 8.16 22 10.4 22h3.2c2.24 0 3.36 0 4.216-.436a4 4 0 0 0 1.748-1.748C20 18.96 20 17.84 20 15.6V9.651c0-.787 0-1.257-.058-1.651M14 2.058q.143.02.277.053c.408.098.798.26 1.156.478.404.248.75.594 1.442 1.286l1.25 1.25c.692.692 1.038 1.038 1.286 1.442a4 4 0 0 1 .479 1.156q.031.134.052.277",
	"M8 13h8M8 17h5",
]);
export const FileUp = createIcon("FileUp", [
	"M14 2.058V3.2c0 1.68 0 2.52.327 3.162a3 3 0 0 0 1.311 1.311C16.28 8 17.12 8 18.8 8h1.142M14 2.058C13.607 2 13.136 2 12.349 2H10.4c-2.24 0-3.36 0-4.216.436a4 4 0 0 0-1.748 1.748C4 5.04 4 6.16 4 8.4v7.2c0 2.24 0 3.36.436 4.216a4 4 0 0 0 1.748 1.748C7.04 22 8.16 22 10.4 22h3.2c2.24 0 3.36 0 4.216-.436a4 4 0 0 0 1.748-1.748C20 18.96 20 17.84 20 15.6V9.651c0-.787 0-1.257-.058-1.651M14 2.058q.143.02.277.053c.408.098.798.26 1.156.478.404.248.75.594 1.442 1.286l1.25 1.25c.692.692 1.038 1.038 1.286 1.442a4 4 0 0 1 .479 1.156q.031.134.052.277",
	"M12 18v-6",
	"M15 14.415A15.1 15.1 -180 0 0 12.297 11.605C12.21 11.535 12.105 11.5 12 11.5M9 14.415A15.1 15.1 -180 0 1 11.703 11.605A0.475 0.475 -180 0 1 12 11.5",
]);
export const FolderOpen = createIcon("FolderOpen", [
	"M19 10L19 10C19 8.95 19 8.425 18.796 8.024A1.875 1.875 0 0 0 17.976 7.204C17.575 7 17.05 7 16 7L12.4 7Q11.6 7 11.188 6.314L10.212 4.686Q9.8 4 9 4L7.8 4C6.12 4 5.28 4 4.638 4.327A3 3 0 0 0 3.327 5.638C3 6.28 3 7.12 3 8.8L3 19.5",
	"M3 19.5L5.69 12.979Q6.3 11.5 7.9 11.5L20.4 11.5Q22 11.5 21.406 12.986L19.691 17.272Q18.8 19.5 16.4 19.5L3 19.5Z",
]);
export const FolderPlus = createIcon("FolderPlus", [
	"M2 9.4c0-2.24 0-3.36.436-4.216a4 4 0 0 1 1.748-1.748C5.04 3 6.16 3 8.4 3h.316c.47 0 .704 0 .917.065a1.5 1.5 0 0 1 .517.276c.172.142.302.337.563.728l.575.862c.26.391.39.586.562.728a1.5 1.5 0 0 0 .517.276c.213.065.448.065.917.065H15.6c2.24 0 3.36 0 4.216.436a4 4 0 0 1 1.748 1.748C22 9.04 22 10.16 22 12.4v2.2c0 2.24 0 3.36-.436 4.216a4 4 0 0 1-1.748 1.748C18.96 21 17.84 21 15.6 21H8.4c-2.24 0-3.36 0-4.216-.436a4 4 0 0 1-1.748-1.748C2 17.96 2 16.84 2 14.6z",
	"M12 11v6M9 14h6",
]);
export const FolderUp = createIcon("FolderUp", [
	"M2 9.4c0-2.24 0-3.36.436-4.216a4 4 0 0 1 1.748-1.748C5.04 3 6.16 3 8.4 3h.316c.47 0 .704 0 .917.065a1.5 1.5 0 0 1 .517.276c.172.142.302.337.563.728l.575.862c.26.391.39.586.562.728a1.5 1.5 0 0 0 .517.276c.213.065.448.065.917.065H15.6c2.24 0 3.36 0 4.216.436a4 4 0 0 1 1.748 1.748C22 9.04 22 10.16 22 12.4v2.2c0 2.24 0 3.36-.436 4.216a4 4 0 0 1-1.748 1.748C18.96 21 17.84 21 15.6 21H8.4c-2.24 0-3.36 0-4.216-.436a4 4 0 0 1-1.748-1.748C2 17.96 2 16.84 2 14.6z",
	"M12 17.5V11.5",
	"M15 13.415A15.1 15.1 -180 0 0 12.297 10.605C12.21 10.535 12.105 10.5 12 10.5M9 13.415A15.1 15.1 -180 0 1 11.703 10.605A0.475 0.475 -180 0 1 12 10.5",
]);
export const Gauge = createIcon("Gauge", ["M4.03 17.5A9.15 9.15 0 1 1 19.97 17.5", "M12 13l3.5-3.5"]);
export const GitBranch = createIcon("GitBranch", pika.GitBranchIcon);
export const GitPullRequest = createIcon("GitPullRequest", [
	"M3.5 5.5a2.5 2.5 0 1 0 5 0 2.5 2.5 0 1 0 -5 0Z",
	"M3.5 18.5a2.5 2.5 0 1 0 5 0 2.5 2.5 0 1 0 -5 0Z",
	"M15.5 18.5a2.5 2.5 0 1 0 5 0 2.5 2.5 0 1 0 -5 0Z",
	"M6 8v8",
	"M18 16L18 10.3C18 8.62 18 7.78 17.673 7.138A3 3 0 0 0 16.362 5.827C15.72 5.5 14.88 5.5 13.2 5.5L12.5 5.5",
	"M14.526 2.9A13.087 13.087 90 0 0 12.091 5.243C12.03 5.318 12 5.409 12 5.5M14.526 8.1A13.087 13.087 90 0 1 12.091 5.757A0.412 0.412 90 0 1 12 5.5",
]);
export const Globe = createIcon("Globe", pika.GlobeIcon);
export const Hash = createIcon("Hash", ["M4 9h16M4 15h16M10 3 8 21M16 3l-2 18"]);
export const History = createIcon("History", [
	"M4 8A9 9 0 1 1 3 12",
	"M4 2.786C3.738 4.419 3.69 6.071 3.858 7.7A0.5 0.5 180 0 0 4 8M4 8A0.5 0.5 180 0 0 4.301 8.143A18.8 18.8 180 0 0 9.214 8.001",
	"M12 8v4.816a.5.5 0 0 0 .231.422L15 15",
]);
export const Image = createIcon("Image", pika.PhotoImageIcon);
export const ImageIcon = createIcon("ImageIcon", pika.PhotoImageIcon);
export const Inbox = createIcon("Inbox", [
	"M8.4 4L15.6 4C17.84 4 18.96 4 19.816 4.436A4 4 0 0 1 21.564 6.184C22 7.04 22 8.16 22 10.4L22 13.6C22 15.84 22 16.96 21.564 17.816A4 4 0 0 1 19.816 19.564C18.96 20 17.84 20 15.6 20L8.4 20C6.16 20 5.04 20 4.184 19.564A4 4 0 0 1 2.436 17.816C2 16.96 2 15.84 2 13.6L2 10.4C2 8.16 2 7.04 2.436 6.184A4 4 0 0 1 4.184 4.436C5.04 4 6.16 4 8.4 4Z",
	"M2.5 13h3.9c.6 0 .9.4 1.2.9l.4.7c.3.5.6.9 1.2.9h5.6c.6 0 .9-.4 1.2-.9l.4-.7c.3-.5.6-.9 1.2-.9h3.9",
]);
export const Info = createIcon("Info", pika.InformationCircleIcon);
export const Italic = createIcon("Italic", ["M10 4h9M5 20h9M15 4 9 20"]);
export const KeyRound = createIcon("KeyRound", pika.KeyLeftIcon);
export const Keyboard = createIcon("Keyboard", pika.KeyboardWirelessIcon);
export const Laptop = createIcon("Laptop", pika.LaptopIcon);
export const Lightbulb = createIcon("Lightbulb", pika.BulbOnIcon);
export const Link = createIcon("Link", pika.LinkChainHorizontalIcon);
export const ListChecks = createIcon("ListChecks", [
	"M8.03 6.318L9.481 7.768A9.3 9.3 0 0 1 12.308 4.707L12.371 4.665",
	"M8.03 13.318L9.481 14.768A9.3 9.3 0 0 1 12.308 11.707L12.371 11.665",
	"M13 6.5h8M13 13.5h8M13 19h8",
]);
export const ListTodo = createIcon("ListTodo", [
	"M5.4 4L6.6 4C7.44 4 7.86 4 8.181 4.164A1.5 1.5 0 0 1 8.837 4.819C9 5.14 9 5.56 9 6.4L9 7.6C9 8.44 9 8.86 8.837 9.181A1.5 1.5 0 0 1 8.181 9.837C7.86 10 7.44 10 6.6 10L5.4 10C4.56 10 4.14 10 3.819 9.837A1.5 1.5 0 0 1 3.164 9.181C3 8.86 3 8.44 3 7.6L3 6.4C3 5.56 3 5.14 3.164 4.819A1.5 1.5 0 0 1 3.819 4.164C4.14 4 4.56 4 5.4 4Z",
	"M8.03 15.818L9.481 17.268A9.3 9.3 0 0 1 12.308 14.207L12.371 14.165",
	"M13 7h8M13 13h8M13 19h8",
]);
export const LayoutGridPlus = createIcon("LayoutGridPlus", [
	"M5.5 3h2A2.5 2.5 0 0 1 10 5.5v2A2.5 2.5 0 0 1 7.5 10h-2A2.5 2.5 0 0 1 3 7.5v-2A2.5 2.5 0 0 1 5.5 3Z",
	"M16.5 3h2A2.5 2.5 0 0 1 21 5.5v2a2.5 2.5 0 0 1-2.5 2.5h-2A2.5 2.5 0 0 1 14 7.5v-2A2.5 2.5 0 0 1 16.5 3Z",
	"M5.5 14h2a2.5 2.5 0 0 1 2.5 2.5v2A2.5 2.5 0 0 1 7.5 21h-2A2.5 2.5 0 0 1 3 18.5v-2A2.5 2.5 0 0 1 5.5 14Z",
	"M17.5 14v7M14 17.5h7",
]);
export const Lock = createIcon("Lock", pika.LockCloseIcon);
export const LogIn = createIcon("LogIn", pika.LogInRightIcon);
export const LogOut = createIcon("LogOut", pika.LogOutRightIcon);
export const Mail = createIcon("Mail", pika.EnvelopeIcon);
export const Maximize2 = createIcon("Maximize2", [
	"M20 9.214C20.262 7.581 20.31 5.929 20.142 4.3A0.5 0.5 0 0 0 20 4M20 4A0.5 0.5 0 0 0 19.699 3.857A18.8 18.8 0 0 0 14.786 3.999",
	"M20 4l-6 6",
	"M4 14.786C3.738 16.419 3.69 18.071 3.858 19.7A0.5 0.5 180 0 0 4 20M4 20A0.5 0.5 180 0 0 4.301 20.143A18.8 18.8 180 0 0 9.214 20.001",
	"M4 20l6-6",
]);
export const Menu = createIcon("Menu", pika.BurgerMenuThreeIcon);
export const MessageCircle = createIcon("MessageCircle", [
	"M21 12a9 9 0 0 1-10.272 8.91c-1.203-.17-1.805-.255-1.964-.267-.257-.02-.165-.016-.423-.014-.159 0-.34.014-.702.04l-2.153.153c-.857.062-1.286.092-1.607-.06a1.35 1.35 0 0 1-.641-.641c-.152-.32-.122-.75-.06-1.607l.153-2.153c.026-.362.04-.543.04-.702.002-.258.006-.166-.014-.423-.012-.159-.098-.76-.268-1.964A9 9 0 1 1 21 12Z",
]);
export const MessageSquare = createIcon("MessageSquare", [
	"M9.4 4L14.6 4C16.84 4 17.96 4 18.816 4.436A4 4 0 0 1 20.564 6.184C21 7.04 21 8.16 21 10.4L21 10.6C21 12.84 21 13.96 20.564 14.816A4 4 0 0 1 18.816 16.564C17.96 17 16.84 17 14.6 17L10 17Q8.5 17 7.287 17.882L3.97 20.294Q3 21 3 19.8L3 10.4C3 8.16 3 7.04 3.436 6.184A4 4 0 0 1 5.184 4.436C6.04 4 7.16 4 9.4 4Z",
]);
export const Minimize2 = createIcon("Minimize2", [
	"M14 4.786C13.738 6.419 13.69 8.071 13.858 9.7A0.5 0.5 180 0 0 14 10M14 10A0.5 0.5 180 0 0 14.301 10.143A18.8 18.8 180 0 0 19.214 10.001",
	"M14 10l6.5-6.5",
	"M10 19.214C10.262 17.581 10.31 15.929 10.142 14.3A0.5 0.5 0 0 0 10 14M10 14A0.5 0.5 0 0 0 9.699 13.857A18.8 18.8 0 0 0 4.786 13.999",
	"M10 14l-6.5 6.5",
]);
export const Monitor = createIcon("Monitor", [
	"M6.8 3L17.2 3C18.88 3 19.72 3 20.362 3.327A3 3 0 0 1 21.673 4.638C22 5.28 22 6.12 22 7.8L22 12.2C22 13.88 22 14.72 21.673 15.362A3 3 0 0 1 20.362 16.673C19.72 17 18.88 17 17.2 17L6.8 17C5.12 17 4.28 17 3.638 16.673A3 3 0 0 1 2.327 15.362C2 14.72 2 13.88 2 12.2L2 7.8C2 6.12 2 5.28 2.327 4.638A3 3 0 0 1 3.638 3.327C4.28 3 5.12 3 6.8 3Z",
	"M12 17v4M8 21h8",
]);
export const MoreHorizontal = createIcon("MoreHorizontal", pika.ThreeDotsMenuHorizontalIcon);
export const Paperclip = createIcon("Paperclip", pika.PaperclipVerticalIcon);
export const Pin = createIcon("Pin", pika.PinIcon);
export const PinOff = createIcon("PinOff", [
	"M12 21v-5.307m0 0c-2.201 0-4.39-.184-6.567-.495a.504.504 0 0 1-.433-.5 4.54 4.54 0 0 1 2.194-3.886c.63-.381 1.034-1.029.85-1.788l-.986-4.092a1.6 1.6 0 0 1 1.406-1.967c2.366-.22 4.706-.22 7.072 0a1.6 1.6 0 0 1 1.406 1.967l-.986 4.092c-.183.76.22 1.407.85 1.788A4.54 4.54 0 0 1 19 14.698a.504.504 0 0 1-.433.5c-2.178.31-4.366.495-6.567.495Z",
	"M3.5 3.5l17 17",
]);
export const Pause = createIcon("Pause", ["M8 5v14", "M16 5v14"]);
export const Play = createIcon("Play", [
	"M6.85 11.761C6.85 8.467 6.85 6.82 7.54 5.9A3.45 3.45 0 0 1 10.054 4.527C11.199 4.447 12.584 5.337 15.355 7.117L15.728 7.356C18.132 8.902 19.334 9.675 19.748 10.657A3.45 3.45 0 0 1 19.748 13.343C19.334 14.325 18.132 15.098 15.728 16.644L15.355 16.883C12.584 18.663 11.199 19.553 10.054 19.473A3.45 3.45 0 0 1 7.54 18.095C6.852 17.175 6.852 15.531 6.852 12.237Z",
]);
export const Plug = createIcon("Plug", ["M9 8V3M15 8V3M12 21v-4M6 8h12v3a6 6 0 0 1-12 0z"]);
export const Plus = createIcon("Plus", pika.PlusIcon);
export const Power = createIcon("Power", ["M12 3v8", "M18.36 6.64a9 9 0 1 1-12.73 0"]);
export const Quote = createIcon("Quote", [
	"M10 11.5H6.5A1.5 1.5 0 0 1 5 10V7.5A1.5 1.5 0 0 1 6.5 6h2A1.5 1.5 0 0 1 10 7.5v4.5c0 3-1.5 5-4.5 6",
	"M19 11.5h-3.5A1.5 1.5 0 0 1 14 10V7.5A1.5 1.5 0 0 1 15.5 6h2A1.5 1.5 0 0 1 19 7.5v4.5c0 3-1.5 5-4.5 6",
]);
export const RefreshCw = createIcon("RefreshCw", pika.RefreshIcon);
export const Repeat = createIcon("Repeat", [
	"M3 11.5L3 10.8C3 9.12 3 8.28 3.327 7.638A3 3 0 0 1 4.638 6.327C5.28 6 6.12 6 7.8 6L20.5 6",
	"M17.502 9.6A18.12 18.12 -90 0 0 20.874 6.356C20.958 6.252 21 6.126 21 6M17.502 2.4A18.12 18.12 -90 0 1 20.874 5.644A0.57 0.57 -90 0 1 21 6",
	"M21 12.5L21 13.2C21 14.88 21 15.72 20.673 16.362A3 3 0 0 1 19.362 17.673C18.72 18 17.88 18 16.2 18L3.5 18",
	"M6.498 14.4A18.12 18.12 90 0 0 3.126 17.644C3.042 17.748 3 17.874 3 18M6.498 21.6A18.12 18.12 90 0 1 3.126 18.356A0.57 0.57 90 0 1 3 18",
]);
export const Reply = createIcon("Reply", [
	"M8.358 7A25.167 25.167 90 0 0 3.675 11.505C3.558 11.65 3.5 11.825 3.5 12M8.358 17A25.167 25.167 90 0 1 3.675 12.495A0.792 0.792 90 0 1 3.5 12",
	"M3.5 12L13.6 12C15.84 12 16.96 12 17.816 12.436A4 4 0 0 1 19.564 14.184C20 15.04 20 16.16 20 18.4L20 19",
]);
export const RotateCcw = createIcon("RotateCcw", [
	"M4 8A9 9 0 1 1 3 12",
	"M4 2.786C3.738 4.419 3.69 6.071 3.858 7.7A0.5 0.5 180 0 0 4 8M4 8A0.5 0.5 180 0 0 4.301 8.143A18.8 18.8 180 0 0 9.214 8.001",
]);
export const Search = createIcon("Search", pika.SearchIcon);
export const Settings = createIcon("Settings", pika.Settings01Icon);
export const Settings2 = createIcon("Settings2", pika.FilterHorizontalIcon);
export const Share = createIcon("Share", [
	"M8 9L8 9C6.95 9 6.425 9 6.024 9.204A1.875 1.875 0 0 0 5.204 10.024C5 10.425 5 10.95 5 12L5 16.2C5 17.88 5 18.72 5.327 19.362A3 3 0 0 0 6.638 20.673C7.28 21 8.12 21 9.8 21L14.2 21C15.88 21 16.72 21 17.362 20.673A3 3 0 0 0 18.673 19.362C19 18.72 19 17.88 19 16.2L19 12C19 10.95 19 10.425 18.796 10.024A1.875 1.875 0 0 0 17.976 9.204C17.575 9 17.05 9 16 9L16 9",
	"M12 15V3.5",
	"M15.6 6.498A18.12 18.12 -180 0 0 12.356 3.126C12.252 3.042 12.126 3 12 3M8.4 6.498A18.12 18.12 -180 0 1 11.644 3.126A0.57 0.57 -180 0 1 12 3",
]);
export const ShieldCheck = createIcon("ShieldCheck", pika.ShieldCheckIcon);
export const Slash = createIcon("Slash", ["M16.5 3.5l-9 17"]);
export const Smartphone = createIcon("Smartphone", pika.PhoneIcon);
export const SmilePlus = createIcon("SmilePlus", [
	"M21.1 12.5A9.15 9.15 0 1 1 11.5 2.86",
	"M8.5 14.5c.8 1 2 1.5 3.5 1.5s2.7-.5 3.5-1.5",
	"M9 9.5h.01",
	"M15 9.5h.01",
	"M19 2v6M16 5h6",
]);
export const Sparkles = createIcon("Sparkles", pika.SparkleAi01Icon);
export const Square = createIcon("Square", [
	"M10.4 4L13.6 4C15.84 4 16.96 4 17.816 4.436A4 4 0 0 1 19.564 6.184C20 7.04 20 8.16 20 10.4L20 13.6C20 15.84 20 16.96 19.564 17.816A4 4 0 0 1 17.816 19.564C16.96 20 15.84 20 13.6 20L10.4 20C8.16 20 7.04 20 6.184 19.564A4 4 0 0 1 4.436 17.816C4 16.96 4 15.84 4 13.6L4 10.4C4 8.16 4 7.04 4.436 6.184A4 4 0 0 1 6.184 4.436C7.04 4 8.16 4 10.4 4Z",
]);
export const Pencil = createIcon("Pencil", pika.PencilEditIcon);
export const SquarePen = createIcon("SquarePen", [
	"M11 3L10.2 3C7.68 3 6.42 3 5.457 3.491A4.5 4.5 0 0 0 3.491 5.457C3 6.42 3 7.68 3 10.2L3 13.8C3 16.32 3 17.58 3.491 18.543A4.5 4.5 0 0 0 5.457 20.51C6.42 21 7.68 21 10.2 21L13.8 21C16.32 21 17.58 21 18.543 20.51A4.5 4.5 0 0 0 20.51 18.543C21 17.58 21 16.32 21 13.8L21 13",
	"M11.136 11.423C11.142 11.216 11.144 11.113 11.169 11.015Q11.202 10.885 11.274 10.77C11.327 10.685 11.399 10.612 11.545 10.465L18.725 3.255A0.864 0.864 0 0 1 19.805 3.138A3.465 3.465 0 0 1 20.867 4.219C21.09 4.576 21.018 5.029 20.726 5.322L13.59 12.489C13.439 12.641 13.363 12.717 13.275 12.771A0.88 0.88 0 0 1 13.022 12.876C12.921 12.901 12.814 12.9 12.6 12.9L11.1 12.897Z",
]);
export const SquareTerminal = createIcon("SquareTerminal", [
	"M9.4 3L14.6 3C16.84 3 17.96 3 18.816 3.436A4 4 0 0 1 20.564 5.184C21 6.04 21 7.16 21 9.4L21 14.6C21 16.84 21 17.96 20.564 18.816A4 4 0 0 1 18.816 20.564C17.96 21 16.84 21 14.6 21L9.4 21C7.16 21 6.04 21 5.184 20.564A4 4 0 0 1 3.436 18.816C3 17.96 3 16.84 3 14.6L3 9.4C3 7.16 3 6.04 3.436 5.184A4 4 0 0 1 5.184 3.436C6.04 3 7.16 3 9.4 3Z",
	"M7.601 14.4A12.24 12.24 -90 0 0 9.936 12.179C10.021 12.074 10.021 11.927 9.936 11.821A12.24 12.24 -90 0 0 7.601 9.6",
	"M12.5 15h4",
]);
export const Star = createIcon("Star", pika.StarIcon);
export const Terminal = createIcon("Terminal", [
	"M4.901 17.6A28.56 28.56 -90 0 0 10.352 12.417C10.549 12.172 10.549 11.829 10.352 11.583A28.56 28.56 -90 0 0 4.901 6.4",
	"M13 18.5h7",
]);
export const Trash2 = createIcon("Trash2", pika.DeleteDustbin01Icon);
export const TriangleAlert = createIcon("TriangleAlert", pika.AlertTriangleIcon);
export const Underline = createIcon("Underline", ["M7 4v6a5 5 0 0 0 10 0V4M5 20h14"]);
export const Undo2 = createIcon("Undo2", [
	"M8.858 4A25.167 25.167 90 0 0 4.175 8.505C4.058 8.65 4 8.825 4 9M8.858 14A25.167 25.167 90 0 1 4.175 9.495A0.792 0.792 90 0 1 4 9",
	"M4 9h10.5a5.5 5.5 0 0 1 0 11H11",
]);
export const Upload = createIcon("Upload", pika.UploadUpIcon);
export const UserRound = createIcon("UserRound", pika.UserIcon);
export const Users = createIcon("Users", [
	"M5.5 7.5a3.5 3.5 0 1 0 7 0 3.5 3.5 0 1 0 -7 0Z",
	"M12.5 15h-7A3.5 3.5 0 0 0 2 18.5 2 2 0 0 0 4 20.5h10a2 2 0 0 0 2-2 3.5 3.5 0 0 0-3.5-3.5Z",
	"M15.5 4.3a3.5 3.5 0 0 1 0 6.4",
	"M18.5 15a3.5 3.5 0 0 1 3.5 3.5 2 2 0 0 1-2 2",
]);
export const Wallet = createIcon("Wallet", pika.WalletIcon);
export const Wand2 = createIcon("Wand2", [
	"M3.5 20.5 13 11",
	"M17.5 0.12C17.961 3.747 19.394 5.982 23.332 6.6C19.595 7.186 17.982 9.284 17.5 13.08C17.018 9.284 15.405 7.186 11.668 6.6C15.405 6.014 17.018 3.916 17.5 0.12Z",
]);
export const Webhook = createIcon("Webhook", [
	"M18 16.98h-5.99c-1.1 0-1.95.94-2.48 1.9A4 4 0 0 1 2 17c.01-.7.2-1.4.57-2",
	"m6 17 3.13-5.78c.53-.97.1-2.18-.5-3.1a4 4 0 1 1 6.89-4.06",
	"m12 6 3.13 5.73C15.66 12.7 16.9 13 18 13a4 4 0 0 1 0 8",
]);
export const Wrench = createIcon("Wrench", [
	"M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.106-3.105c.32-.322.863-.22.983.218a6 6 0 0 1-8.259 7.057l-7.91 7.91a1 1 0 0 1-2.999-3l7.91-7.91a6 6 0 0 1 7.057-8.259c.438.12.54.662.219.984z",
]);
export const X = createIcon("X", pika.MultipleCrossCancelIcon);
export const Zap = createIcon("Zap", pika.LightningThunderElectricOnIcon);
