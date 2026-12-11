import { Component, type ErrorInfo, type ReactNode } from "react";

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
}

export class ErrorBoundary extends Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  public state: ErrorBoundaryState = { hasError: false };

  public static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  public componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("Application ErrorBoundary caught:", error, info.componentStack);
  }

  public render() {
    if (this.state.hasError) {
      return (
        <div
          dir="rtl"
          className="flex min-h-dvh w-full items-center justify-center bg-[#0f131a] p-6 text-white"
        >
          <div className="w-full max-w-md rounded-3xl border border-white/10 bg-[#161b24] p-6 text-center shadow-2xl">
            <h1 className="text-lg font-bold">حدث خطأ غير متوقع</h1>
            <p className="mt-2 text-sm text-white/70">
              يمكنك إعادة تحميل الصفحة لاستعادة الجلسة بشكل آمن.
            </p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="mt-5 inline-flex min-h-[42px] items-center justify-center rounded-full bg-[#1f8bff] px-6 py-2 text-sm font-semibold text-white hover:bg-[#3397ff] transition-colors cursor-pointer"
            >
              إعادة تحميل التطبيق
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
